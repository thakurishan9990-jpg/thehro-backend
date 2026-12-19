import { and, eq, inArray } from 'drizzle-orm';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { guests, hotels, offers, reviews, rewardCodes, whatsappConsents, whatsappMessages } from '../db/schema.js';
import { activeOffer, formatCode, issueCode } from './rewards.js';
import { upsertGuest } from './guests.js';
import { ProviderError, type WhatsAppProvider } from './whatsapp/provider.js';
import { createTrackedLink, isOptedOut, renderTemplate, resolveTemplate, sendTemplateMessage } from './whatsapp/send.js';

type Deps = { db: Db; config: Config; whatsapp: WhatsAppProvider };
type Hotel = typeof hotels.$inferSelect;
type Code = typeof rewardCodes.$inferSelect;
type Offer = typeof offers.$inferSelect;

/** Words the guest's pre-filled WhatsApp message starts with. */
export const CLAIM_KEYWORD = 'REWARD';
const CLAIM_RE = /^\s*REWARD\s*[:#-]?\s*([A-Za-z0-9]{6,12})\s*$/i;

const DEFAULT_REWARD_TEXT =
  'Thank you for reviewing {{hotel_name}}, {{guest_name}}! Your reward: {{offer}}.\n' +
  'Code: {{code}} (valid till {{expiry}})\nBook direct: {{link}}\n\nReply STOP to stop messages.';

/** wa.me link that opens WhatsApp with "REWARD <claim code>" ready to send to our number. */
export function claimLink(config: Config, claimCode: string | null) {
  if (config.WHATSAPP_REWARD_MODE !== 'click_to_chat' || !config.WHATSAPP_BUSINESS_NUMBER || !claimCode) return null;
  const text = `${CLAIM_KEYWORD} ${claimCode}`;
  return { url: `https://wa.me/${config.WHATSAPP_BUSINESS_NUMBER.slice(1)}?text=${encodeURIComponent(text)}`, text };
}

export function parseClaim(text: string) {
  return CLAIM_RE.exec(text)?.[1]?.toUpperCase() ?? null;
}

async function rewardVars(deps: Deps, hotel: Hotel, code: Code, offer: Offer, guest: { id: string; name: string | null }) {
  const link = await createTrackedLink(deps.db, deps.config, {
    hotelId: hotel.id,
    source: 'whatsapp',
    campaign: 'review_reward',
    targetPath: `/h/${hotel.slug}?code=${code.code}#book`,
    guestId: guest.id,
  });
  return {
    hotel_name: hotel.name,
    guest_name: guest.name ?? 'there',
    offer: offer.title,
    code: formatCode(code.code),
    link: link.url,
    expiry: code.expiresAt ? code.expiresAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: hotel.timezone }) : '',
  };
}

async function alreadyMessaged(db: Db, codeId: string) {
  const [row] = await db
    .select({ id: whatsappMessages.id })
    .from(whatsappMessages)
    .where(and(eq(whatsappMessages.rewardCodeId, codeId), inArray(whatsappMessages.status, ['queued', 'sent', 'delivered', 'read'])))
    .limit(1);
  return Boolean(row);
}

/** Free-form reply inside the 24h window the guest opened by messaging us. Logged like every other message. */
async function sendFreeText(deps: Deps, args: { hotelId: string; phone: string; guestId: string | null; reviewId?: string; rewardCodeId?: string; body: string }) {
  const [msg] = await deps.db
    .insert(whatsappMessages)
    .values({
      hotelId: args.hotelId,
      guestId: args.guestId,
      phoneE164: args.phone,
      direction: 'outbound',
      reviewId: args.reviewId ?? null,
      rewardCodeId: args.rewardCodeId ?? null,
      renderedBody: args.body,
      status: 'queued',
    })
    .returning();
  try {
    const { providerMessageId } = await deps.whatsapp.sendText(args.phone, args.body);
    const [u] = await deps.db.update(whatsappMessages).set({ status: 'sent', providerMessageId, sentAt: new Date() }).where(eq(whatsappMessages.id, msg!.id)).returning();
    return u!;
  } catch (err) {
    const [u] = await deps.db
      .update(whatsappMessages)
      .set({
        status: 'failed',
        errorCode: err instanceof ProviderError ? err.code : 'provider_error',
        errorMessage: String((err as Error).message ?? err).slice(0, 1000),
        failedAt: new Date(),
      })
      .where(eq(whatsappMessages.id, msg!.id))
      .returning();
    return u!;
  }
}

async function freeRewardText(deps: Deps, hotel: Hotel, code: Code, offer: Offer, guest: { id: string; name: string | null }) {
  const template = await resolveTemplate(deps.db, hotel.id, 'review_reward', { approvedOnly: false });
  return renderTemplate(template?.body ?? DEFAULT_REWARD_TEXT, await rewardVars(deps, hotel, code, offer, guest));
}

/**
 * After a review becomes verified: issue the hotel's reward code and get it to the guest on WhatsApp.
 * - template mode: push it with the approved template (needs the guest's opt-in and phone).
 * - click_to_chat mode: the guest claims it by messaging us; if they already did, reply now (free).
 * The reward never depends on the star rating: rewarding only good reviews is review-gating,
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
  if (await alreadyMessaged(db, code.id)) return { status: 'already_sent' as const, code };

  if (deps.config.WHATSAPP_REWARD_MODE === 'click_to_chat') {
    // Only reply if the guest has already messaged us (window open); otherwise wait for their claim.
    if (!row.review.whatsappClaimedAt) return { status: 'awaiting_claim' as const, code };
    const message = await sendFreeText(deps, {
      hotelId: row.hotel.id,
      phone: row.guest.phoneE164,
      guestId: row.guest.id,
      reviewId,
      rewardCodeId: code.id,
      body: await freeRewardText(deps, row.hotel, code, offer, row.guest),
    });
    return { status: 'sent' as const, code, message };
  }

  const message = await sendTemplateMessage(
    { db, provider: deps.whatsapp },
    {
      hotelId: row.hotel.id,
      phone: row.guest.phoneE164,
      purpose: 'review_reward',
      guestId: row.guest.id,
      reviewId,
      rewardCodeId: code.id,
      vars: await rewardVars(deps, row.hotel, code, offer, row.guest),
    },
  );
  return { status: 'sent' as const, code, message };
}

/**
 * Guest sent "REWARD <claim code>" to our number. They wrote first, so replying is free and
 * their message is itself the opt-in. Unknown codes get no reply (nothing to leak).
 */
export async function claimRewardByWhatsapp(deps: Deps, phone: string, claimCode: string) {
  const { db } = deps;
  const [row] = await db
    .select({ review: reviews, hotel: hotels, guest: guests })
    .from(reviews)
    .innerJoin(hotels, eq(hotels.id, reviews.hotelId))
    .leftJoin(guests, eq(guests.id, reviews.guestId))
    .where(eq(reviews.whatsappClaimCode, claimCode));
  if (!row) return { status: 'unknown_code' as const };
  const reply = (body: string, guestId: string | null) => sendFreeText(deps, { hotelId: row.hotel.id, phone, guestId, reviewId: row.review.id, body });

  if (row.guest?.phoneE164 && row.guest.phoneE164 !== phone) {
    await reply(`This reward link belongs to another phone number. Please use the number you gave on the review form.`, null);
    return { status: 'other_number' as const };
  }
  if (await isOptedOut(db, phone)) return { status: 'opted_out' as const };

  const guest = row.guest ?? (await upsertGuest(db, phone, row.review.guestDisplayName));
  await db.transaction(async (tx) => {
    await tx
      .update(reviews)
      .set({ guestId: guest.id, whatsappOptIn: true, whatsappClaimedAt: row.review.whatsappClaimedAt ?? new Date() })
      .where(eq(reviews.id, row.review.id));
    if (!row.review.whatsappClaimedAt) {
      await tx.insert(whatsappConsents).values({
        phoneE164: phone,
        hotelId: row.hotel.id,
        source: 'click_to_chat',
        reviewId: row.review.id,
        consentText: `${CLAIM_KEYWORD} ${claimCode}`,
      });
    }
  });

  if (row.review.verificationStatus !== 'verified') {
    await reply(`Thanks for reviewing ${row.hotel.name}! We are checking your stay; your reward will be sent here once it is verified.`, guest.id);
    return { status: 'pending_verification' as const };
  }
  const offer = await activeOffer(db, row.hotel.id, 'verified_review');
  if (!offer) {
    await reply(`Thanks for reviewing ${row.hotel.name}! There is no reward running right now.`, guest.id);
    return { status: 'no_offer' as const };
  }
  const code = await issueCode(db, { hotelId: row.hotel.id, offer, guestId: guest.id, reviewId: row.review.id });
  if (!code) {
    await reply(`Thanks for reviewing ${row.hotel.name}! You have already received the maximum rewards for this offer.`, guest.id);
    return { status: 'limit_reached' as const };
  }
  // Re-sending is fine here: the guest asked again, and the reply costs nothing.
  const message = await sendFreeText(deps, {
    hotelId: row.hotel.id,
    phone,
    guestId: guest.id,
    reviewId: row.review.id,
    rewardCodeId: code.id,
    body: await freeRewardText(deps, row.hotel, code, offer, guest),
  });
  return { status: 'sent' as const, code, message };
}
