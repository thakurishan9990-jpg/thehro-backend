import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { clientIp, requireHotelRole } from '../auth/session.js';
import { hotels, qrCards, reviews, stays, visits, whatsappConsents } from '../db/schema.js';
import { upsertGuest } from '../domain/guests.js';
import { claimLink, rewardVerifiedReview } from '../domain/review-reward.js';
import { audit } from '../lib/audit.js';
import { background } from '../lib/background.js';
import { normaliseCode, randomCode } from '../lib/codes.js';
import { hashToken } from '../lib/crypto.js';
import { ApiError, notFound } from '../lib/errors.js';
import { decodeCursor, page, PageQuery } from '../lib/paging.js';
import { RateLimiter } from '../lib/rate-limit.js';
import { optText, PhoneE164, Slug } from '../lib/validation.js';

export const CONSENT_TEXT = 'Send me my reward code and occasional offers from this hotel on WhatsApp. Reply STOP anytime to opt out.';
const SUB_RATING_KEYS = ['cleanliness', 'staff', 'location', 'value', 'comfort', 'food'] as const;
const Stars = z.number().int().min(1).max(5);

const SubmitReview = z
  .object({
    cardCode: z.string().trim().max(20).optional(),
    bookingRef: optText(60),
    ratingOverall: Stars,
    subRatings: z.partialRecord(z.enum(SUB_RATING_KEYS), Stars).optional(),
    title: optText(120),
    body: optText(4000),
    guestName: optText(80),
    phone: PhoneE164.optional(),
    whatsappOptIn: z.boolean().default(false),
    stayMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
    sessionId: z.string().max(100).optional(),
  })
  .refine((v) => !v.whatsappOptIn || v.phone, { message: 'Phone number is needed to send the reward on WhatsApp', path: ['phone'] });

export function serializePublicReview(r: typeof reviews.$inferSelect) {
  return {
    id: r.id,
    guestName: r.guestDisplayName ? r.guestDisplayName.split(' ')[0] : 'Guest', // first name only, for privacy
    ratingOverall: r.ratingOverall,
    subRatings: r.subRatings,
    title: r.title,
    body: r.body,
    stayMonth: r.stayMonth?.slice(0, 7) ?? null,
    ownerReply: r.ownerReply,
    createdAt: r.createdAt,
  };
}

/** Mounted at /public */
export function publicReviewRoutes() {
  const r = new Hono<AppEnv>();
  const submitLimiter = new RateLimiter({ name: 'review', max: 5, windowMs: 60 * 60 * 1000 });
  const cardLimiter = new RateLimiter({ name: 'card', max: 60, windowMs: 60 * 60 * 1000 });

  // Frontend page /c/:code calls this when a QR card is scanned, then shows that hotel's review form.
  r.get('/cards/:code', async (c) => {
    const db = c.get('db');
    if (!(await cardLimiter.hit(db, c.get('config').APP_SECRET, clientIp(c) ?? 'unknown'))) throw new ApiError(429, 'rate_limited', 'Too many requests');
    const code = normaliseCode(c.req.param('code'));
    const [row] = await db
      .select({ card: qrCards, slug: hotels.slug, name: hotels.name, hotelStatus: hotels.status })
      .from(qrCards)
      .innerJoin(hotels, eq(hotels.id, qrCards.hotelId))
      .where(eq(qrCards.code, code));
    if (!row || row.hotelStatus !== 'active') throw notFound('Card');
    await db
      .update(qrCards)
      .set({ scanCount: sql`${qrCards.scanCount} + 1`, firstScannedAt: row.card.firstScannedAt ?? new Date() })
      .where(eq(qrCards.id, row.card.id));
    return c.json({
      code,
      hotel: { slug: row.slug, name: row.name },
      canReview: row.card.status === 'unassigned' || row.card.status === 'issued',
      reason: row.card.status === 'used' ? 'already_reviewed' : row.card.status === 'void' ? 'card_void' : null,
    });
  });

  r.get('/hotels/:slug/reviews', async (c) => {
    const slug = Slug.safeParse(c.req.param('slug'));
    if (!slug.success) throw notFound('Hotel');
    const q = PageQuery.parse(c.req.query());
    const cur = decodeCursor(q.cursor);
    const db = c.get('db');
    const [h] = await db.select({ id: hotels.id }).from(hotels).where(and(eq(hotels.slug, slug.data), eq(hotels.status, 'active')));
    if (!h) throw notFound('Hotel');
    const rows = await db
      .select()
      .from(reviews)
      .where(
        and(
          eq(reviews.hotelId, h.id),
          eq(reviews.moderationStatus, 'approved'),
          eq(reviews.verificationStatus, 'verified'),
          cur ? sql`(${reviews.createdAt}, ${reviews.id}) < (${cur.t}, ${cur.id})` : undefined,
        ),
      )
      .orderBy(desc(reviews.createdAt), desc(reviews.id))
      .limit(q.limit + 1);
    const p = page(rows, q.limit);
    c.header('cache-control', 'public, max-age=0, s-maxage=60');
    return c.json({ items: p.items.map(serializePublicReview), nextCursor: p.nextCursor });
  });

  r.post('/hotels/:slug/reviews', async (c) => {
    const db = c.get('db');
    const config = c.get('config');
    const slug = Slug.safeParse(c.req.param('slug'));
    if (!slug.success) throw notFound('Hotel');
    const body = SubmitReview.parse(await c.req.json());
    const ip = clientIp(c) ?? 'unknown';
    if (!(await submitLimiter.hit(db, config.APP_SECRET, `${ip}|${slug.data}`))) {
      throw new ApiError(429, 'rate_limited', 'Too many reviews from this connection. Please try later.');
    }
    const [hotel] = await db.select().from(hotels).where(and(eq(hotels.slug, slug.data), eq(hotels.status, 'active')));
    if (!hotel) throw notFound('Hotel');

    const review = await db.transaction(async (tx) => {
      // --- verification ---
      let verification: { status: 'verified' | 'unverified'; method: string | null; qrCardId: string | null; stayId: string | null } = {
        status: 'unverified',
        method: null,
        qrCardId: null,
        stayId: null,
      };
      if (body.cardCode) {
        const [card] = await tx
          .select()
          .from(qrCards)
          .where(and(eq(qrCards.code, normaliseCode(body.cardCode)), eq(qrCards.hotelId, hotel.id)))
          .for('update');
        if (!card) throw new ApiError(422, 'card_invalid', 'This card is not valid for this hotel');
        if (card.status === 'used') throw new ApiError(409, 'card_used', 'A review has already been submitted with this card');
        if (card.status === 'void') throw new ApiError(422, 'card_invalid', 'This card is no longer valid');
        await tx.update(qrCards).set({ status: 'used' }).where(eq(qrCards.id, card.id));
        verification = { status: 'verified', method: 'qr_card', qrCardId: card.id, stayId: card.stayId };
      } else if (body.bookingRef) {
        const [stay] = await tx.select({ id: stays.id }).from(stays).where(and(eq(stays.hotelId, hotel.id), eq(stays.bookingRef, body.bookingRef)));
        const [taken] = stay ? await tx.select({ id: reviews.id }).from(reviews).where(eq(reviews.stayId, stay.id)).limit(1) : [];
        if (stay && !taken) verification = { status: 'verified', method: 'booking_ref_match', qrCardId: null, stayId: stay.id };
      }

      // --- source attribution ---
      let source: 'qr_scan' | 'whatsapp' | 'organic' | 'google' | 'social' | 'other' = body.cardCode ? 'qr_scan' : 'organic';
      if (!body.cardCode && body.sessionId) {
        const [v] = await tx.select({ source: visits.source }).from(visits).where(and(eq(visits.hotelId, hotel.id), eq(visits.sessionId, body.sessionId)));
        if (v) source = v.source;
      }

      const guest = body.phone ? await upsertGuest(tx, body.phone, body.guestName) : null;
      const [rv] = await tx
        .insert(reviews)
        .values({
          hotelId: hotel.id,
          guestId: guest?.id ?? null,
          stayId: verification.stayId,
          qrCardId: verification.qrCardId,
          bookingRef: body.bookingRef ?? null,
          guestDisplayName: body.guestName ?? null,
          ratingOverall: body.ratingOverall,
          subRatings: body.subRatings ?? null,
          title: body.title ?? null,
          body: body.body ?? null,
          stayMonth: body.stayMonth ? `${body.stayMonth}-01` : null,
          whatsappOptIn: body.whatsappOptIn,
          whatsappClaimCode: randomCode(8),
          verificationStatus: verification.status,
          verificationMethod: verification.method,
          source,
          ipHash: hashToken(ip, config.APP_SECRET),
          userAgent: c.req.header('user-agent')?.slice(0, 300) ?? null,
        })
        .returning();
      if (body.whatsappOptIn && body.phone) {
        await tx.insert(whatsappConsents).values({ phoneE164: body.phone, hotelId: hotel.id, source: 'review_form', reviewId: rv!.id, consentText: CONSENT_TEXT });
      }
      return rv!;
    });

    if (review.verificationStatus === 'verified') {
      background(rewardVerifiedReview({ db, config, whatsapp: c.get('whatsapp') }, review.id));
    }
    return c.json(
      {
        id: review.id,
        verified: review.verificationStatus === 'verified',
        rewardOnWhatsapp: review.verificationStatus === 'verified' && review.whatsappOptIn,
        // Show as a "Get my code on WhatsApp" button: opens WhatsApp with the claim message ready to send.
        whatsappClaim: claimLink(config, review.whatsappClaimCode),
        message:
          review.verificationStatus === 'verified'
            ? 'Thank you! Your review will appear after a quick check.'
            : 'Thank you! We will verify your stay and then publish your review.',
      },
      201,
    );
  });

  return r;
}

/** Mounted at /admin/hotels/:hotelId */
export function adminReviewRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  r.get('/reviews', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const q = PageQuery.extend({
      moderation: z.enum(['pending', 'approved', 'hidden']).optional(),
      verification: z.enum(['unverified', 'verified', 'rejected']).optional(),
      maxRating: z.coerce.number().int().min(1).max(5).optional(),
    }).parse(c.req.query());
    const cur = decodeCursor(q.cursor);
    const rows = await c
      .get('db')
      .select()
      .from(reviews)
      .where(
        and(
          eq(reviews.hotelId, hotelId),
          q.moderation ? eq(reviews.moderationStatus, q.moderation) : undefined,
          q.verification ? eq(reviews.verificationStatus, q.verification) : undefined,
          q.maxRating ? sql`${reviews.ratingOverall} <= ${q.maxRating}` : undefined,
          cur ? sql`(${reviews.createdAt}, ${reviews.id}) < (${cur.t}, ${cur.id})` : undefined,
        ),
      )
      .orderBy(desc(reviews.createdAt), desc(reviews.id))
      .limit(q.limit + 1);
    const p = page(rows, q.limit);
    // Staff see everything except the abuse-prevention fields.
    return c.json({ ...p, items: p.items.map(({ ipHash: _i, userAgent: _u, ...rest }) => rest) });
  });

  const Moderate = z.object({
    moderationStatus: z.enum(['pending', 'approved', 'hidden']).optional(),
    verificationStatus: z.enum(['unverified', 'verified', 'rejected']).optional(),
    moderationNote: optText(500),
  });

  async function moderate(c: import('hono').Context<AppEnv>, hotelId: string, ids: string[], body: z.infer<typeof Moderate>) {
    const db = c.get('db');
    const user = c.get('user')!;
    const before = await db.select().from(reviews).where(and(eq(reviews.hotelId, hotelId), inArray(reviews.id, ids)));
    if (before.length !== ids.length) throw notFound('Review');
    const updated = await db
      .update(reviews)
      .set({
        ...body,
        ...(body.moderationStatus ? { moderatedBy: user.id, moderatedAt: new Date() } : {}),
        ...(body.verificationStatus === 'verified' ? { verificationMethod: 'staff' } : {}),
      })
      .where(and(eq(reviews.hotelId, hotelId), inArray(reviews.id, ids)))
      .returning();
    for (const b of before) {
      await audit(db, { hotelId, actorUserId: user.id, action: 'review.moderate', entityType: 'review', entityId: b.id, diff: body });
      if (body.verificationStatus === 'verified' && b.verificationStatus !== 'verified') {
        background(rewardVerifiedReview({ db, config: c.get('config'), whatsapp: c.get('whatsapp') }, b.id));
      }
    }
    const [h] = await db.select({ slug: hotels.slug }).from(hotels).where(eq(hotels.id, hotelId));
    if (h) c.get('revalidator').hotelChanged(h.slug);
    return updated;
  }

  r.patch('/reviews/:reviewId', staff, async (c) => {
    const body = Moderate.parse(await c.req.json());
    const [u] = await moderate(c, c.req.param('hotelId')!, [c.req.param('reviewId')], body);
    const { ipHash: _i, userAgent: _u, ...rest } = u!;
    return c.json(rest);
  });

  r.post('/reviews/bulk', staff, async (c) => {
    const { ids, ...body } = Moderate.extend({ ids: z.array(z.string().uuid()).min(1).max(100) }).parse(await c.req.json());
    const updated = await moderate(c, c.req.param('hotelId')!, [...new Set(ids)], body);
    return c.json({ updated: updated.length });
  });

  r.put('/reviews/:reviewId/reply', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const { reply } = z.object({ reply: optText(2000) }).parse(await c.req.json());
    const [u] = await db
      .update(reviews)
      .set({ ownerReply: reply ?? null, ownerRepliedAt: reply ? new Date() : null })
      .where(and(eq(reviews.id, c.req.param('reviewId')), eq(reviews.hotelId, hotelId)))
      .returning({ id: reviews.id, ownerReply: reviews.ownerReply, ownerRepliedAt: reviews.ownerRepliedAt });
    if (!u) throw notFound('Review');
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'review.reply', entityType: 'review', entityId: u.id });
    const [h] = await db.select({ slug: hotels.slug }).from(hotels).where(eq(hotels.id, hotelId));
    if (h) c.get('revalidator').hotelChanged(h.slug);
    return c.json(u);
  });

  return r;
}
