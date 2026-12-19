import { and, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { requireHotelRole } from '../auth/session.js';
import type { DbOrTx } from '../db/client.js';
import { bookingChannel, bookingRequests, hotels, offers, rewardCodes, roomTypes, stays, trackedLinks, visits } from '../db/schema.js';
import { upsertGuest } from '../domain/guests.js';
import { effectiveStatus, findCode } from '../domain/rewards.js';
import { audit } from '../lib/audit.js';
import { normaliseCode, randomCode } from '../lib/codes.js';
import { hashToken, randomToken } from '../lib/crypto.js';
import { parseCsv } from '../lib/csv.js';
import { ApiError, notFound } from '../lib/errors.js';
import { decodeCursor, page, PageQuery } from '../lib/paging.js';
import { optText, Paise, PhoneE164, Slug } from '../lib/validation.js';

type Source = 'qr_scan' | 'whatsapp' | 'organic' | 'google' | 'social' | 'other';
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const nightsBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** Where did this visitor come from? Tracked link > explicit src/utm > referrer > organic. */
export function inferSource(v: { linkSource?: Source | null; src?: string | null; utmSource?: string | null; referrer?: string | null }): Source {
  if (v.linkSource) return v.linkSource;
  const hint = (v.src ?? v.utmSource ?? '').toLowerCase();
  if (['qr', 'qr_scan', 'card'].includes(hint)) return 'qr_scan';
  if (['wa', 'whatsapp'].includes(hint)) return 'whatsapp';
  if (hint === 'google') return 'google';
  if (['instagram', 'facebook', 'fb', 'ig', 'social'].includes(hint)) return 'social';
  if (hint) return 'other';
  let host = '';
  try {
    host = v.referrer ? new URL(v.referrer).hostname : '';
  } catch {
    /* ignore bad referrer */
  }
  if (/(^|\.)google\./.test(host)) return 'google';
  if (/(facebook|instagram|t\.co|twitter|x\.com|linkedin|youtube)/.test(host)) return 'social';
  if (/whatsapp|wa\.me/.test(host)) return 'whatsapp';
  return 'organic';
}

async function activeHotelBySlug(db: DbOrTx, raw: string) {
  const slug = Slug.safeParse(raw);
  if (!slug.success) throw notFound('Hotel');
  const [h] = await db.select().from(hotels).where(and(eq(hotels.slug, slug.data), eq(hotels.status, 'active')));
  if (!h) throw notFound('Hotel');
  return h;
}

/** Mounted at the app root: short links in WhatsApp messages. */
export function redirectRoutes() {
  const r = new Hono<AppEnv>();
  r.get('/r/:code', async (c) => {
    const db = c.get('db');
    const base = c.get('config').FRONTEND_BASE_URL.replace(/\/$/, '');
    const [link] = await db
      .update(trackedLinks)
      .set({ clickCount: sql`${trackedLinks.clickCount} + 1` })
      .where(eq(trackedLinks.code, normaliseCode(c.req.param('code'))))
      .returning();
    if (!link) return c.redirect(base, 302);
    const url = new URL(base + link.targetPath);
    url.searchParams.set('tl', link.code); // frontend passes this back on POST /visits
    return c.redirect(url.toString(), 302);
  });
  return r;
}

/** Mounted at /public */
export function publicBookingRoutes() {
  const r = new Hono<AppEnv>();

  // Called once per browser session when a hotel page loads.
  r.post('/hotels/:slug/visits', async (c) => {
    const db = c.get('db');
    const h = await activeHotelBySlug(db, c.req.param('slug'));
    const b = z
      .object({
        sessionId: z.string().min(8).max(100),
        trackedLinkCode: z.string().max(20).optional(),
        src: z.string().max(40).optional(),
        utmSource: z.string().max(100).optional(),
        utmMedium: z.string().max(100).optional(),
        utmCampaign: z.string().max(100).optional(),
        referrer: z.string().max(500).optional(),
        landedPath: z.string().max(500).optional(),
      })
      .parse(await c.req.json());
    const [link] = b.trackedLinkCode
      ? await db.select().from(trackedLinks).where(and(eq(trackedLinks.code, normaliseCode(b.trackedLinkCode)), eq(trackedLinks.hotelId, h.id)))
      : [];
    const source = inferSource({ linkSource: link?.source, src: b.src, utmSource: b.utmSource, referrer: b.referrer });
    const [v] = await db
      .insert(visits)
      .values({
        hotelId: h.id,
        sessionId: b.sessionId,
        source,
        trackedLinkId: link?.id ?? null,
        utmSource: b.utmSource ?? null,
        utmMedium: b.utmMedium ?? null,
        utmCampaign: b.utmCampaign ?? null,
        referrer: b.referrer ?? null,
        landedPath: b.landedPath ?? null,
      })
      .onConflictDoNothing() // first landing of the session wins attribution
      .returning({ id: visits.id, source: visits.source });
    return c.json(v ?? { duplicate: true }, v ? 201 : 200);
  });

  // Public check of a reward code (shows the offer, never the guest).
  r.get('/hotels/:slug/reward-codes/:code', async (c) => {
    const db = c.get('db');
    const h = await activeHotelBySlug(db, c.req.param('slug'));
    const code = await findCode(db, h.id, c.req.param('code'));
    if (!code) return c.json({ valid: false, reason: 'not_found' });
    const status = effectiveStatus(code);
    const [offer] = await db.select({ title: offers.title, terms: offers.terms, minNights: offers.minNights }).from(offers).where(eq(offers.id, code.offerId));
    return c.json({ valid: status === 'issued', reason: status === 'issued' ? null : status, offer, expiresAt: code.expiresAt });
  });

  const RequestFields = z.object({
    sessionId: z.string().max(100).optional(),
    roomTypeId: z.string().uuid().nullable().optional(),
    checkIn: IsoDate.optional(),
    checkOut: IsoDate.optional(),
    adults: z.number().int().min(1).max(20).optional(),
    children: z.number().int().min(0).max(20).optional(),
    rewardCode: z.string().max(20).optional(),
    contactMethod: z.enum(['whatsapp', 'call', 'upi_page', 'form']).optional(),
    guestName: optText(80),
    phone: PhoneE164.optional(),
    note: optText(500),
  });

  async function resolveRequestFields(db: DbOrTx, hotelId: string, b: z.infer<typeof RequestFields>) {
    if (b.checkIn && b.checkOut && nightsBetween(b.checkIn, b.checkOut) < 1) throw new ApiError(422, 'validation_failed', 'Check-out must be after check-in');
    let room: typeof roomTypes.$inferSelect | undefined;
    if (b.roomTypeId) {
      [room] = await db.select().from(roomTypes).where(and(eq(roomTypes.id, b.roomTypeId), eq(roomTypes.hotelId, hotelId), eq(roomTypes.status, 'active')));
      if (!room) throw notFound('Room type');
    }
    let rewardCodeId: string | undefined;
    if (b.rewardCode) {
      const code = await findCode(db, hotelId, b.rewardCode);
      if (!code || effectiveStatus(code) !== 'issued') throw new ApiError(422, 'reward_code_invalid', 'This reward code is not valid');
      rewardCodeId = code.id;
    }
    const nights = b.checkIn && b.checkOut ? nightsBetween(b.checkIn, b.checkOut) : undefined;
    const unit = room ? (room.directPricePaise ?? room.basePricePaise) : undefined;
    return {
      ...(b.roomTypeId !== undefined ? { roomTypeId: b.roomTypeId } : {}),
      ...(b.checkIn ? { checkIn: b.checkIn } : {}),
      ...(b.checkOut ? { checkOut: b.checkOut } : {}),
      ...(nights ? { nights } : {}),
      ...(nights && unit !== undefined ? { quotedAmountPaise: nights * unit } : {}),
      ...(b.adults ? { adults: b.adults } : {}),
      ...(b.children !== undefined ? { children: b.children } : {}),
      ...(rewardCodeId ? { rewardCodeId } : {}),
      ...(b.contactMethod ? { contactMethod: b.contactMethod } : {}),
      ...(b.guestName ? { guestName: b.guestName } : {}),
      ...(b.phone ? { guestPhoneE164: b.phone } : {}),
      ...(b.note ? { note: b.note } : {}),
    };
  }

  // "Book direct" pressed. Returns an editToken so the same browser can complete the request.
  r.post('/hotels/:slug/booking-requests', async (c) => {
    const db = c.get('db');
    const h = await activeHotelBySlug(db, c.req.param('slug'));
    const b = RequestFields.extend({ submit: z.boolean().default(false) }).parse(await c.req.json());
    const fields = await resolveRequestFields(db, h.id, b);
    const [visit] = b.sessionId ? await db.select().from(visits).where(and(eq(visits.hotelId, h.id), eq(visits.sessionId, b.sessionId))) : [];
    const editToken = randomToken(24);
    const guest = b.phone ? await upsertGuest(db, b.phone, b.guestName) : null;
    const [req] = await db
      .insert(bookingRequests)
      .values({
        hotelId: h.id,
        ...fields,
        sessionId: b.sessionId ?? null,
        visitId: visit?.id ?? null,
        source: visit?.source ?? 'organic',
        trackedLinkId: visit?.trackedLinkId ?? null,
        guestId: guest?.id ?? null,
        editTokenHash: hashToken(editToken, c.get('config').APP_SECRET),
        status: b.submit ? 'submitted' : 'clicked',
      })
      .returning();
    return c.json({ id: req!.id, editToken, status: req!.status, nights: req!.nights, quotedAmountPaise: req!.quotedAmountPaise }, 201);
  });

  r.patch('/booking-requests/:id', async (c) => {
    const db = c.get('db');
    const token = c.req.header('x-edit-token');
    if (!token) throw new ApiError(401, 'unauthorized', 'Missing edit token');
    const [req] = await db
      .select()
      .from(bookingRequests)
      .where(and(eq(bookingRequests.id, c.req.param('id')), eq(bookingRequests.editTokenHash, hashToken(token, c.get('config').APP_SECRET))));
    if (!req) throw notFound('Booking request');
    if (!['clicked', 'submitted'].includes(req.status)) throw new ApiError(409, 'locked', 'The hotel is already handling this request');
    const b = RequestFields.extend({ submit: z.boolean().optional() }).parse(await c.req.json());
    const fields = await resolveRequestFields(db, req.hotelId, b);
    const guest = b.phone ? await upsertGuest(db, b.phone, b.guestName) : null;
    const [u] = await db
      .update(bookingRequests)
      .set({ ...fields, ...(guest ? { guestId: guest.id } : {}), ...(b.submit ? { status: 'submitted' as const } : {}) })
      .where(eq(bookingRequests.id, req.id))
      .returning();
    return c.json({ id: u!.id, status: u!.status, nights: u!.nights, quotedAmountPaise: u!.quotedAmountPaise });
  });

  return r;
}

const StayFields = z.object({
  bookingRef: optText(60),
  channel: z.enum(bookingChannel.enumValues),
  roomTypeId: z.string().uuid().nullable().optional(),
  checkIn: IsoDate,
  checkOut: IsoDate,
  amountPaise: Paise.nullable().optional(),
  guestName: optText(80),
  guestPhone: PhoneE164.optional(),
});

/** Mounted at /admin/hotels/:hotelId */
export function adminBookingRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  // ---- direct-booking inbox ----
  r.get('/booking-requests', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const q = PageQuery.extend({ status: z.enum(bookingRequests.status.enumValues).optional(), source: z.string().optional() }).parse(c.req.query());
    const cur = decodeCursor(q.cursor);
    const rows = await c
      .get('db')
      .select()
      .from(bookingRequests)
      .where(
        and(
          eq(bookingRequests.hotelId, hotelId),
          q.status ? eq(bookingRequests.status, q.status) : undefined,
          q.source ? sql`${bookingRequests.source}::text = ${q.source}` : undefined,
          cur ? sql`(${bookingRequests.createdAt}, ${bookingRequests.id}) < (${cur.t}, ${cur.id})` : undefined,
        ),
      )
      .orderBy(desc(bookingRequests.createdAt), desc(bookingRequests.id))
      .limit(q.limit + 1);
    const p = page(rows, q.limit);
    return c.json({ ...p, items: p.items.map(({ editTokenHash: _t, ...rest }) => rest) });
  });

  // contacted / cancelled, or confirmed → creates a direct stay and redeems the reward code.
  r.patch('/booking-requests/:id', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const user = c.get('user')!;
    const b = z
      .object({
        status: z.enum(['contacted', 'confirmed', 'cancelled']),
        bookingRef: optText(60),
        amountPaise: Paise.nullable().optional(),
        checkIn: IsoDate.optional(),
        checkOut: IsoDate.optional(),
      })
      .parse(await c.req.json());
    const result = await db.transaction(async (tx) => {
      const [req] = await tx.select().from(bookingRequests).where(and(eq(bookingRequests.id, c.req.param('id')), eq(bookingRequests.hotelId, hotelId))).for('update');
      if (!req) throw notFound('Booking request');
      if (req.status === 'confirmed') throw new ApiError(409, 'already_confirmed', 'Already confirmed');
      let stayId: string | null = null;
      if (b.status === 'confirmed') {
        const checkIn = b.checkIn ?? req.checkIn;
        const checkOut = b.checkOut ?? req.checkOut;
        if (!checkIn || !checkOut) throw new ApiError(422, 'validation_failed', 'Check-in and check-out dates are needed to confirm');
        let rewardCodeId: string | null = null;
        if (req.rewardCodeId) {
          const [code] = await tx.select().from(rewardCodes).where(eq(rewardCodes.id, req.rewardCodeId)).for('update');
          if (code && effectiveStatus(code) === 'issued') rewardCodeId = code.id;
        }
        const [stay] = await tx
          .insert(stays)
          .values({
            hotelId,
            guestId: req.guestId,
            bookingRef: b.bookingRef ?? `DIRECT-${randomCode(6)}`,
            channel: 'direct',
            roomTypeId: req.roomTypeId,
            checkIn,
            checkOut,
            amountPaise: b.amountPaise ?? req.quotedAmountPaise,
            bookingRequestId: req.id,
            rewardCodeId,
            createdBy: user.id,
          })
          .returning();
        stayId = stay!.id;
        if (rewardCodeId) {
          await tx.update(rewardCodes).set({ status: 'redeemed', redeemedAt: new Date(), redeemedBy: user.id, redeemedStayId: stayId }).where(eq(rewardCodes.id, rewardCodeId));
        }
      }
      const [u] = await tx
        .update(bookingRequests)
        .set({ status: b.status, handledBy: user.id, ...(stayId ? { stayId } : {}) })
        .where(eq(bookingRequests.id, req.id))
        .returning();
      return u!;
    });
    await audit(db, { hotelId, actorUserId: user.id, action: `booking_request.${b.status}`, entityType: 'booking_request', entityId: result.id, diff: b });
    const { editTokenHash: _t, ...rest } = result;
    return c.json(rest);
  });

  // ---- stays (all channels, incl. OTA → direct vs OTA ratio) ----
  r.get('/stays', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const q = PageQuery.extend({ channel: z.enum(bookingChannel.enumValues).optional(), from: IsoDate.optional(), to: IsoDate.optional() }).parse(c.req.query());
    const cur = decodeCursor(q.cursor);
    const rows = await c
      .get('db')
      .select()
      .from(stays)
      .where(
        and(
          eq(stays.hotelId, hotelId),
          q.channel ? eq(stays.channel, q.channel) : undefined,
          q.from ? sql`${stays.checkIn} >= ${q.from}` : undefined,
          q.to ? sql`${stays.checkIn} <= ${q.to}` : undefined,
          cur ? sql`(${stays.createdAt}, ${stays.id}) < (${cur.t}, ${cur.id})` : undefined,
        ),
      )
      .orderBy(desc(stays.createdAt), desc(stays.id))
      .limit(q.limit + 1);
    return c.json(page(rows, q.limit));
  });

  async function insertStay(tx: DbOrTx, hotelId: string, userId: string, b: z.infer<typeof StayFields>, upsert: boolean) {
    if (nightsBetween(b.checkIn, b.checkOut) < 1) throw new ApiError(422, 'validation_failed', 'Check-out must be after check-in');
    if (b.roomTypeId) {
      const [rt] = await tx.select({ id: roomTypes.id }).from(roomTypes).where(and(eq(roomTypes.id, b.roomTypeId), eq(roomTypes.hotelId, hotelId)));
      if (!rt) throw notFound('Room type');
    }
    const guest = b.guestPhone ? await upsertGuest(tx, b.guestPhone, b.guestName) : null;
    const values = {
      hotelId,
      guestId: guest?.id ?? null,
      bookingRef: b.bookingRef ?? null,
      channel: b.channel,
      roomTypeId: b.roomTypeId ?? null,
      checkIn: b.checkIn,
      checkOut: b.checkOut,
      amountPaise: b.amountPaise ?? null,
      createdBy: userId,
    };
    if (upsert && b.bookingRef) {
      const [row] = await tx
        .insert(stays)
        .values(values)
        .onConflictDoUpdate({
          target: [stays.hotelId, stays.bookingRef],
          set: { channel: values.channel, checkIn: values.checkIn, checkOut: values.checkOut, amountPaise: values.amountPaise, ...(guest ? { guestId: guest.id } : {}) },
        })
        .returning();
      return row!;
    }
    const [row] = await tx.insert(stays).values(values).returning();
    return row!;
  }

  r.post('/stays', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const b = StayFields.parse(await c.req.json());
    if (b.bookingRef) {
      const [dup] = await db.select({ id: stays.id }).from(stays).where(and(eq(stays.hotelId, hotelId), eq(stays.bookingRef, b.bookingRef)));
      if (dup) throw new ApiError(409, 'duplicate_booking_ref', 'A stay with this booking reference already exists');
    }
    const stay = await insertStay(db, hotelId, c.get('user')!.id, b, false);
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'stay.create', entityType: 'stay', entityId: stay.id });
    return c.json(stay, 201);
  });

  r.patch('/stays/:id', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const b = StayFields.omit({ guestName: true, guestPhone: true }).partial().parse(await c.req.json());
    const [cur] = await db.select().from(stays).where(and(eq(stays.id, c.req.param('id')), eq(stays.hotelId, hotelId)));
    if (!cur) throw notFound('Stay');
    if (nightsBetween(b.checkIn ?? cur.checkIn, b.checkOut ?? cur.checkOut) < 1) throw new ApiError(422, 'validation_failed', 'Check-out must be after check-in');
    try {
      const [u] = await db.update(stays).set(b).where(eq(stays.id, cur.id)).returning();
      await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'stay.update', entityType: 'stay', entityId: cur.id, diff: b });
      return c.json(u);
    } catch (e) {
      if (String((e as { cause?: { code?: string } }).cause?.code) === '23505') throw new ApiError(409, 'duplicate_booking_ref', 'Another stay has this booking reference');
      throw e;
    }
  });

  /**
   * CSV import of OTA / PMS bookings. Header row required. Columns (case-insensitive):
   *   booking_ref, channel, check_in, check_out, amount (₹), guest_name, guest_phone, room (room slug, optional)
   * Rows with an existing booking_ref are updated. Returns per-row errors instead of failing the file.
   */
  r.post('/stays/import', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const text = await c.req.text();
    if (text.length > 2_000_000) throw new ApiError(422, 'too_large', 'CSV is larger than 2 MB; split it');
    const rows = parseCsv(text);
    if (rows.length < 2) throw new ApiError(422, 'validation_failed', 'CSV needs a header row and at least one data row');
    const header = rows[0]!.map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
    const col = (name: string) => header.indexOf(name);
    for (const req of ['channel', 'check_in', 'check_out']) if (col(req) < 0) throw new ApiError(422, 'validation_failed', `Missing column: ${req}`);
    const rooms = await db.select({ id: roomTypes.id, slug: roomTypes.slug }).from(roomTypes).where(eq(roomTypes.hotelId, hotelId));
    const roomBySlug = new Map(rooms.map((r) => [r.slug, r.id]));
    const channelAlias: Record<string, string> = { 'booking.com': 'booking_com', booking: 'booking_com', makemytrip: 'mmt', goibibo: 'goibibo', airbnb: 'airbnb', agoda: 'agoda', expedia: 'expedia', direct: 'direct', 'walk-in': 'walk_in', walkin: 'walk_in' };

    const errors: { row: number; error: string }[] = [];
    let imported = 0;
    for (const [i, cells] of rows.slice(1).entries()) {
      if (cells.every((x) => !x.trim())) continue;
      const get = (n: string) => (col(n) >= 0 ? (cells[col(n)] ?? '').trim() : '');
      const rawChannel = get('channel').toLowerCase();
      const amount = get('amount').replace(/[₹,\s]/g, '');
      const parsed = StayFields.safeParse({
        bookingRef: get('booking_ref') || null,
        channel: channelAlias[rawChannel] ?? rawChannel.replace(/[\s.-]+/g, '_'),
        checkIn: get('check_in'),
        checkOut: get('check_out'),
        amountPaise: amount ? Math.round(Number(amount) * 100) : null,
        guestName: get('guest_name') || null,
        guestPhone: get('guest_phone') || undefined,
        roomTypeId: get('room') ? (roomBySlug.get(get('room')) ?? '00000000-0000-0000-0000-000000000000') : null,
      });
      if (!parsed.success) {
        errors.push({ row: i + 2, error: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') });
        continue;
      }
      try {
        await db.transaction((tx) => insertStay(tx, hotelId, c.get('user')!.id, parsed.data, true));
        imported++;
      } catch (e) {
        errors.push({ row: i + 2, error: e instanceof ApiError ? e.message : 'Could not save row' });
      }
    }
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'stays.import', diff: { imported, errors: errors.length } });
    return c.json({ imported, failed: errors.length, errors: errors.slice(0, 200) });
  });

  return r;
}
