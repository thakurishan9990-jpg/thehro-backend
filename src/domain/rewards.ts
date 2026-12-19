import { and, desc, eq, gte, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { hotels, offers, rewardCodes } from '../db/schema.js';
import { hotelPrefix, normaliseCode, randomCode } from '../lib/codes.js';

export type RewardCode = typeof rewardCodes.$inferSelect;
export type Offer = typeof offers.$inferSelect;

/** Active offer for a trigger right now (newest wins). */
export async function activeOffer(db: DbOrTx, hotelId: string, trigger: 'verified_review' | 'manual') {
  const now = new Date();
  const [o] = await db
    .select()
    .from(offers)
    .where(
      and(
        eq(offers.hotelId, hotelId),
        eq(offers.isActive, true),
        eq(offers.trigger, trigger),
        or(isNull(offers.startsAt), lte(offers.startsAt, now)),
        or(isNull(offers.endsAt), gte(offers.endsAt, now)),
      ),
    )
    .orderBy(desc(offers.createdAt))
    .limit(1);
  return o ?? null;
}

/** Human-readable code like DEOD-7K4P-Q2. Stored without dashes. */
export function formatCode(code: string) {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
}

/**
 * Issue a code for an offer to a guest. Returns null when the guest has already used up
 * maxPerGuest for this offer. Idempotent per review (unique offer_id+review_id).
 */
export async function issueCode(
  db: DbOrTx,
  args: { hotelId: string; offer: Offer; guestId: string; reviewId?: string | null },
): Promise<RewardCode | null> {
  if (args.reviewId) {
    const [existing] = await db.select().from(rewardCodes).where(and(eq(rewardCodes.offerId, args.offer.id), eq(rewardCodes.reviewId, args.reviewId)));
    if (existing) return existing;
  }
  const [{ n }] = (await db
    .select({ n: sql<number>`count(*)::int` })
    .from(rewardCodes)
    .where(and(eq(rewardCodes.offerId, args.offer.id), eq(rewardCodes.guestId, args.guestId), ne(rewardCodes.status, 'void')))) as [{ n: number }];
  if (n >= args.offer.maxPerGuest) return null;

  const [hotel] = await db.select({ slug: hotels.slug }).from(hotels).where(eq(hotels.id, args.hotelId));
  const expiresAt = new Date(Date.now() + args.offer.validForDays * 86_400_000);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = hotelPrefix(hotel!.slug) + randomCode(6);
    const rows = await db
      .insert(rewardCodes)
      .values({ hotelId: args.hotelId, offerId: args.offer.id, guestId: args.guestId, code, reviewId: args.reviewId ?? null, expiresAt })
      .onConflictDoNothing()
      .returning();
    if (rows[0]) return rows[0];
    if (args.reviewId) {
      const [existing] = await db.select().from(rewardCodes).where(and(eq(rewardCodes.offerId, args.offer.id), eq(rewardCodes.reviewId, args.reviewId)));
      if (existing) return existing; // a concurrent request issued it
    }
  }
  throw new Error('could not generate a unique reward code');
}

/** Look up a code as typed by a guest/staff ("deod-7k4p q2" works). */
export async function findCode(db: DbOrTx, hotelId: string, typed: string) {
  const [row] = await db
    .select()
    .from(rewardCodes)
    .where(and(eq(rewardCodes.hotelId, hotelId), eq(rewardCodes.code, normaliseCode(typed))));
  return row ?? null;
}

/** issued + past expiry counts as expired even before the nightly job marks it. */
export function effectiveStatus(code: RewardCode, now = new Date()): RewardCode['status'] {
  if (code.status === 'issued' && code.expiresAt && code.expiresAt < now) return 'expired';
  return code.status;
}

export async function expireCodes(db: DbOrTx) {
  const rows = await db
    .update(rewardCodes)
    .set({ status: 'expired' })
    .where(and(eq(rewardCodes.status, 'issued'), lte(rewardCodes.expiresAt, new Date())))
    .returning({ id: rewardCodes.id });
  return rows.length;
}
