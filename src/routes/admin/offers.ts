import { and, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../app.js';
import { requireHotelRole } from '../../auth/session.js';
import { guests, offers, rewardCodes, stays } from '../../db/schema.js';
import { upsertGuest } from '../../domain/guests.js';
import { effectiveStatus, findCode, formatCode, issueCode, type RewardCode } from '../../domain/rewards.js';
import { audit } from '../../lib/audit.js';
import { ApiError, notFound } from '../../lib/errors.js';
import { decodeCursor, page, PageQuery } from '../../lib/paging.js';
import { optText, PhoneE164 } from '../../lib/validation.js';

const OfferFields = z
  .object({
    title: z.string().trim().min(3).max(120),
    description: optText(1000),
    terms: optText(2000),
    kind: z.enum(['percent_off', 'flat_off', 'freebie', 'upgrade']),
    value: z.number().int().min(1).nullable().optional(),
    minNights: z.number().int().min(1).max(60).nullable().optional(),
    validForDays: z.number().int().min(1).max(1095).optional(),
    trigger: z.enum(['verified_review', 'manual']).optional(),
    maxPerGuest: z.number().int().min(1).max(50).optional(),
    isActive: z.boolean().optional(),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
  });

function checkOffer(o: { kind?: string; value?: number | null }) {
  if (o.kind === 'percent_off' && (!o.value || o.value > 90)) throw new ApiError(422, 'validation_failed', 'Percent discount needs a value between 1 and 90');
  if (o.kind === 'flat_off' && !o.value) throw new ApiError(422, 'validation_failed', 'Flat discount needs a value in paise');
}

const serializeCode = (c: RewardCode & { guestPhone?: string | null; guestName?: string | null; offerTitle?: string }) => ({
  ...c,
  display: formatCode(c.code),
  status: effectiveStatus(c),
});

/** Mounted at /admin/hotels/:hotelId */
export function offerRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  r.get('/offers', staff, async (c) => {
    const rows = await c.get('db').select().from(offers).where(eq(offers.hotelId, c.req.param('hotelId')!)).orderBy(desc(offers.createdAt));
    return c.json({ items: rows });
  });

  r.post('/offers', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const b = OfferFields.parse(await c.req.json());
    checkOffer(b);
    const [o] = await c.get('db').insert(offers).values({ ...b, hotelId }).returning();
    await audit(c.get('db'), { hotelId, actorUserId: c.get('user')!.id, action: 'offer.create', entityType: 'offer', entityId: o!.id, diff: b });
    return c.json(o, 201);
  });

  r.patch('/offers/:id', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const b = OfferFields.partial().parse(await c.req.json());
    const [cur] = await db.select().from(offers).where(and(eq(offers.id, c.req.param('id')), eq(offers.hotelId, hotelId)));
    if (!cur) throw notFound('Offer');
    checkOffer({ kind: b.kind ?? cur.kind, value: b.value === undefined ? cur.value : b.value });
    // Codes already issued keep their original terms; editing affects new codes only.
    const [o] = await db.update(offers).set(b).where(eq(offers.id, cur.id)).returning();
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'offer.update', entityType: 'offer', entityId: cur.id, diff: b });
    return c.json(o);
  });

  // Deactivate (offers are never deleted: issued codes point at them).
  r.delete('/offers/:id', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const [o] = await c.get('db').update(offers).set({ isActive: false }).where(and(eq(offers.id, c.req.param('id')), eq(offers.hotelId, hotelId))).returning({ id: offers.id });
    if (!o) throw notFound('Offer');
    await audit(c.get('db'), { hotelId, actorUserId: c.get('user')!.id, action: 'offer.deactivate', entityType: 'offer', entityId: o.id });
    return c.body(null, 204);
  });

  const codeSelect = { code: rewardCodes, guestPhone: guests.phoneE164, guestName: guests.name, offerTitle: offers.title };

  r.get('/reward-codes', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const q = PageQuery.extend({ status: z.enum(['issued', 'redeemed', 'expired', 'void']).optional(), phone: z.string().optional() }).parse(c.req.query());
    const cur = decodeCursor(q.cursor);
    const now = new Date();
    const statusCond =
      q.status === 'expired'
        ? sql`(${rewardCodes.status} = 'expired' or (${rewardCodes.status} = 'issued' and ${rewardCodes.expiresAt} < ${now}))`
        : q.status === 'issued'
          ? sql`(${rewardCodes.status} = 'issued' and (${rewardCodes.expiresAt} is null or ${rewardCodes.expiresAt} >= ${now}))`
          : q.status
            ? eq(rewardCodes.status, q.status)
            : undefined;
    const rows = await c
      .get('db')
      .select(codeSelect)
      .from(rewardCodes)
      .innerJoin(guests, eq(guests.id, rewardCodes.guestId))
      .innerJoin(offers, eq(offers.id, rewardCodes.offerId))
      .where(
        and(
          eq(rewardCodes.hotelId, hotelId),
          statusCond,
          q.phone ? eq(guests.phoneE164, q.phone.replace(/[\s()-]/g, '')) : undefined,
          cur ? sql`(${rewardCodes.createdAt}, ${rewardCodes.id}) < (${cur.t}, ${cur.id})` : undefined,
        ),
      )
      .orderBy(desc(rewardCodes.createdAt), desc(rewardCodes.id))
      .limit(q.limit + 1);
    const flat = rows.map((r) => ({ ...r.code, guestPhone: r.guestPhone, guestName: r.guestName, offerTitle: r.offerTitle }));
    const p = page(flat, q.limit);
    return c.json({ ...p, items: p.items.map(serializeCode) });
  });

  // Front desk: guest reads out a code.
  r.get('/reward-codes/lookup', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const typed = z.string().min(4).max(20).parse(c.req.query('code'));
    const code = await findCode(c.get('db'), hotelId, typed);
    if (!code) throw notFound('Reward code');
    const [row] = await c.get('db').select(codeSelect).from(rewardCodes).innerJoin(guests, eq(guests.id, rewardCodes.guestId)).innerJoin(offers, eq(offers.id, rewardCodes.offerId)).where(eq(rewardCodes.id, code.id));
    return c.json(serializeCode({ ...row!.code, guestPhone: row!.guestPhone, guestName: row!.guestName, offerTitle: row!.offerTitle }));
  });

  // Manually give a guest a code (e.g. goodwill). Does not send WhatsApp by itself.
  r.post('/reward-codes', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const b = z.object({ offerId: z.string().uuid(), phone: PhoneE164, guestName: optText(80) }).parse(await c.req.json());
    const [offer] = await db.select().from(offers).where(and(eq(offers.id, b.offerId), eq(offers.hotelId, hotelId)));
    if (!offer) throw notFound('Offer');
    const guest = await upsertGuest(db, b.phone, b.guestName);
    const code = await issueCode(db, { hotelId, offer, guestId: guest.id });
    if (!code) throw new ApiError(409, 'limit_reached', 'This guest already has the maximum codes for this offer');
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'reward_code.issue', entityType: 'reward_code', entityId: code.id });
    return c.json(serializeCode(code), 201);
  });

  r.post('/reward-codes/:id/redeem', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const b = z.object({ stayId: z.string().uuid().nullable().optional() }).parse(await c.req.json().catch(() => ({})));
    const updated = await db.transaction(async (tx) => {
      const [code] = await tx.select().from(rewardCodes).where(and(eq(rewardCodes.id, c.req.param('id')), eq(rewardCodes.hotelId, hotelId))).for('update');
      if (!code) throw notFound('Reward code');
      const st = effectiveStatus(code);
      if (st !== 'issued') throw new ApiError(409, `code_${st}`, `This code is ${st}`);
      if (b.stayId) {
        const [s] = await tx.select({ id: stays.id }).from(stays).where(and(eq(stays.id, b.stayId), eq(stays.hotelId, hotelId)));
        if (!s) throw notFound('Stay');
        await tx.update(stays).set({ rewardCodeId: code.id }).where(eq(stays.id, b.stayId));
      }
      const [u] = await tx
        .update(rewardCodes)
        .set({ status: 'redeemed', redeemedAt: new Date(), redeemedBy: c.get('user')!.id, redeemedStayId: b.stayId ?? null })
        .where(eq(rewardCodes.id, code.id))
        .returning();
      return u!;
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'reward_code.redeem', entityType: 'reward_code', entityId: updated.id });
    return c.json(serializeCode(updated));
  });

  r.post('/reward-codes/:id/void', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).parse(await c.req.json());
    const [u] = await db
      .update(rewardCodes)
      .set({ status: 'void', voidReason: reason })
      .where(and(eq(rewardCodes.id, c.req.param('id')), eq(rewardCodes.hotelId, hotelId), eq(rewardCodes.status, 'issued')))
      .returning();
    if (!u) throw new ApiError(409, 'not_voidable', 'Only unused codes can be voided');
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'reward_code.void', entityType: 'reward_code', entityId: u.id, diff: { reason } });
    return c.json(serializeCode(u));
  });

  return r;
}
