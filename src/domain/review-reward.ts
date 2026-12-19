import { and, eq, inArray } from 'drizzle-orm';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { guests, hotels, reviews, whatsappMessages } from '../db/schema.js';
import { activeOffer, formatCode, issueCode } from './rewards.js';
import type { WhatsAppProvider } from './whatsapp/provider.js';
import { createTrackedLink, sendTemplateMessage } from './whatsapp/send.js';

type Deps = { db: Db; config: Config; whatsapp: WhatsAppProvider };

/**
 * After a review becomes verified: issue the hotel's reward code and send it on WhatsApp.
 * The reward never depends on the star rating — rewarding only good reviews is review-gating,
 * which breaks platform rules and consumer-protection guidance.
 * Safe to call more than once: the code is idempotent per review and a code is only messaged once.
 */
export async function rewardVerifiedReview(deps: Deps, reviewId: string) {
  const { db } = deps;
  const [row] = await db
    .select({ review: reviews, hotel: hotels, guest: guests })
    .from(reviews)
    .innerJoin(hotels, eq(hotels.id, reviews.hotelId))
    .leftJoin(guests, eq(guests.id, reviews.guestId))
    .where(eq(reviews.id, reviewId));
  if (!row || row.review.verificationStatus !== 'verified' || !row.guest?.phoneE164) return { status: 'skipped' as const };

  const offer = await activeOffer(db, row.hotel.id, 'verified_review');
  if (!offer) return { status: 'no_offer' as const };
  const code = await issueCode(db, { hotelId: row.hotel.id, offer, guestId: row.guest.id, reviewId });
  if (!code) return { status: 'limit_reached' as const };
  if (!row.review.whatsappOptIn) return { status: 'issued_no_whatsapp' as const, code };

  const [already] = await db
    .select({ id: whatsappMessages.id })
    .from(whatsappMessages)
    .where(and(eq(whatsappMessages.rewardCodeId, code.id), inArray(whatsappMessages.status, ['queued', 'sent', 'delivered', 'read'])))
    .limit(1);
  if (already) return { status: 'already_sent' as const, code };

  const link = await createTrackedLink(db, deps.config, {
    hotelId: row.hotel.id,
    source: 'whatsapp',
    campaign: 'review_reward',
    targetPath: `/h/${row.hotel.slug}?code=${code.code}#book`,
    guestId: row.guest.id,
  });
  const message = await sendTemplateMessage(
    { db, provider: deps.whatsapp },
    {
      hotelId: row.hotel.id,
      phone: row.guest.phoneE164,
      purpose: 'review_reward',
      guestId: row.guest.id,
      reviewId,
      rewardCodeId: code.id,
      vars: {
        hotel_name: row.hotel.name,
        guest_name: row.guest.name ?? 'there',
        offer: offer.title,
        code: formatCode(code.code),
        link: link.url,
        expiry: code.expiresAt ? code.expiresAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: row.hotel.timezone }) : '',
      },
    },
  );
  return { status: 'sent' as const, code, message };
}
