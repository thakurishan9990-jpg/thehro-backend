import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  char,
  date,
  index,
  inet,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
  check,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// ---------- helpers ----------
const id = () => uuid('id').primaryKey().defaultRandom();
const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();
const updatedAt = () =>
  ts('updated_at')
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// ---------- enums ----------
export const memberRole = pgEnum('member_role', ['owner', 'staff']);
export const hotelStatus = pgEnum('hotel_status', ['draft', 'active', 'archived']);
export const roomStatus = pgEnum('room_status', ['active', 'hidden', 'archived']);
export const amenityScope = pgEnum('amenity_scope', ['hotel', 'room', 'both']);
export const bookingChannel = pgEnum('booking_channel', [
  'direct',
  'booking_com',
  'mmt',
  'goibibo',
  'agoda',
  'airbnb',
  'expedia',
  'walk_in',
  'other_ota',
]);
export const qrStatus = pgEnum('qr_status', ['unassigned', 'issued', 'used', 'void']);
export const verifStatus = pgEnum('verif_status', ['unverified', 'verified', 'rejected']);
export const modStatus = pgEnum('mod_status', ['pending', 'approved', 'hidden']);
export const trafficSource = pgEnum('traffic_source', [
  'qr_scan',
  'whatsapp',
  'organic',
  'google',
  'social',
  'other',
]);
export const bookingReqStatus = pgEnum('booking_req_status', [
  'clicked',
  'submitted',
  'contacted',
  'confirmed',
  'cancelled',
  'expired',
]);
export const offerKind = pgEnum('offer_kind', ['percent_off', 'flat_off', 'freebie', 'upgrade']);
export const offerTrigger = pgEnum('offer_trigger', ['verified_review', 'manual']);
export const codeStatus = pgEnum('code_status', ['issued', 'redeemed', 'expired', 'void']);
export const tmplStatus = pgEnum('tmpl_status', ['draft', 'submitted', 'approved', 'rejected']);
export const msgDirection = pgEnum('msg_direction', ['outbound', 'inbound']);
export const msgStatus = pgEnum('msg_status', [
  'queued',
  'sent',
  'delivered',
  'read',
  'failed',
  'suppressed_opt_out',
  'received',
]);
export const evVisibility = pgEnum('ev_visibility', ['auto', 'featured', 'hidden']);

// ---------- 1. accounts & access ----------
export const users = pgTable('users', {
  id: id(),
  email: text('email').notNull().unique(), // stored lower-cased by the app
  passwordHash: text('password_hash'), // null until an invite is accepted
  fullName: text('full_name'),
  phoneE164: text('phone_e164'),
  isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
  lastLoginAt: ts('last_login_at'),
  disabledAt: ts('disabled_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const hotels = pgTable(
  'hotels',
  {
    id: id(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    tagline: text('tagline'),
    description: text('description'),
    status: hotelStatus('status').notNull().default('draft'),
    addressLine1: text('address_line1'),
    addressLine2: text('address_line2'),
    locality: text('locality'),
    city: text('city'),
    state: text('state'),
    postalCode: text('postal_code'),
    countryCode: char('country_code', { length: 2 }).notNull().default('IN'),
    latitude: numeric('latitude', { precision: 9, scale: 6 }),
    longitude: numeric('longitude', { precision: 9, scale: 6 }),
    timezone: text('timezone').notNull().default('Asia/Kolkata'),
    currency: char('currency', { length: 3 }).notNull().default('INR'),
    contactPhoneE164: text('contact_phone_e164'),
    whatsappPhoneE164: text('whatsapp_phone_e164'),
    contactEmail: text('contact_email'),
    upiVpa: text('upi_vpa'), // public-facing UPI ID shown to payers (not a secret)
    upiPayeeName: text('upi_payee_name'),
    checkInTime: time('check_in_time'),
    checkOutTime: time('check_out_time'),
    houseRules: text('house_rules').array().notNull().default(sql`'{}'::text[]`),
    policies: jsonb('policies').$type<Record<string, string>>().notNull().default({}),
    directBookingPerks: jsonb('direct_booking_perks')
      .$type<{ title: string; body?: string; icon?: string }[]>()
      .notNull()
      .default([]),
    mapUrl: text('map_url'),
    // Pages listing local events (tourism board, venue calendars) that the events job reads.
    eventSourceUrls: text('event_source_urls').array().notNull().default(sql`'{}'::text[]`),
    eventRadiusKm: integer('event_radius_km').notNull().default(30),
    seoTitle: text('seo_title'),
    seoDescription: text('seo_description'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('hotels_status_idx').on(t.status)],
);

export const hotelMembers = pgTable(
  'hotel_members',
  {
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: memberRole('role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.hotelId, t.userId] }), index('hotel_members_user_idx').on(t.userId)],
);

export const invitations = pgTable('invitations', {
  id: id(),
  hotelId: uuid('hotel_id')
    .notNull()
    .references(() => hotels.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: memberRole('role').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  invitedBy: uuid('invited_by').references(() => users.id),
  expiresAt: ts('expires_at').notNull(),
  acceptedAt: ts('accepted_at'),
  createdAt: createdAt(),
});

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    userAgent: text('user_agent'),
    ip: inet('ip'),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
    createdAt: createdAt(),
  },
  (t) => [index('auth_sessions_user_idx').on(t.userId)],
);

export const passwordResets = pgTable('password_resets', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: createdAt(),
});

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    hotelId: uuid('hotel_id').references(() => hotels.id, { onDelete: 'set null' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    entityType: text('entity_type'),
    entityId: uuid('entity_id'),
    diff: jsonb('diff'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_hotel_idx').on(t.hotelId, t.createdAt)],
);

// ---------- 2. rooms, amenities, media ----------
export const amenities = pgTable('amenities', {
  id: id(),
  code: text('code').notNull().unique(),
  label: text('label').notNull(),
  icon: text('icon'),
  scope: amenityScope('scope').notNull().default('both'),
  createdAt: createdAt(),
});

export const roomTypes = pgTable(
  'room_types',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    basePricePaise: integer('base_price_paise').notNull(),
    directPricePaise: integer('direct_price_paise'),
    maxAdults: smallint('max_adults').notNull().default(2),
    maxChildren: smallint('max_children').notNull().default(0),
    bedType: text('bed_type'),
    sizeSqft: integer('size_sqft'),
    inventoryCount: smallint('inventory_count'),
    status: roomStatus('status').notNull().default('active'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('room_types_hotel_slug_uq').on(t.hotelId, t.slug),
    check('room_types_price_ck', sql`${t.basePricePaise} >= 0`),
  ],
);

export const hotelAmenities = pgTable(
  'hotel_amenities',
  {
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    amenityId: uuid('amenity_id')
      .notNull()
      .references(() => amenities.id, { onDelete: 'cascade' }),
    note: text('note'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.hotelId, t.amenityId] })],
);

export const roomTypeAmenities = pgTable(
  'room_type_amenities',
  {
    roomTypeId: uuid('room_type_id')
      .notNull()
      .references(() => roomTypes.id, { onDelete: 'cascade' }),
    amenityId: uuid('amenity_id')
      .notNull()
      .references(() => amenities.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.roomTypeId, t.amenityId] })],
);

export const media = pgTable(
  'media',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    roomTypeId: uuid('room_type_id').references(() => roomTypes.id, { onDelete: 'cascade' }),
    storageKey: text('storage_key').notNull(),
    altText: text('alt_text'),
    caption: text('caption'),
    width: integer('width'),
    height: integer('height'),
    isCover: boolean('is_cover').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('media_hotel_idx').on(t.hotelId, t.roomTypeId, t.sortOrder)],
);

// ---------- 3. guests, stays, qr cards ----------
export const guests = pgTable('guests', {
  id: id(),
  phoneE164: text('phone_e164').unique(),
  name: text('name'),
  email: text('email'),
  firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const qrCards = pgTable(
  'qr_cards',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    code: text('code').notNull().unique(),
    batchLabel: text('batch_label'),
    stayId: uuid('stay_id').references((): AnyPgColumn => stays.id, { onDelete: 'set null' }),
    status: qrStatus('status').notNull().default('unassigned'),
    issuedAt: ts('issued_at'),
    firstScannedAt: ts('first_scanned_at'),
    scanCount: integer('scan_count').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('qr_cards_hotel_batch_idx').on(t.hotelId, t.batchLabel)],
);

// ---------- 5. tracking (declared before stays/reviews that reference it) ----------
export const trackedLinks = pgTable('tracked_links', {
  id: id(),
  hotelId: uuid('hotel_id')
    .notNull()
    .references(() => hotels.id, { onDelete: 'cascade' }),
  code: text('code').notNull().unique(),
  source: trafficSource('source').notNull(),
  campaign: text('campaign'),
  guestId: uuid('guest_id').references(() => guests.id, { onDelete: 'set null' }),
  whatsappMessageId: uuid('whatsapp_message_id').references((): AnyPgColumn => whatsappMessages.id, {
    onDelete: 'set null',
  }),
  qrCardId: uuid('qr_card_id').references(() => qrCards.id, { onDelete: 'set null' }),
  targetPath: text('target_path').notNull(),
  clickCount: integer('click_count').notNull().default(0),
  createdAt: createdAt(),
});

export const visits = pgTable(
  'visits',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    source: trafficSource('source').notNull(),
    trackedLinkId: uuid('tracked_link_id').references(() => trackedLinks.id, { onDelete: 'set null' }),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    referrer: text('referrer'),
    landedPath: text('landed_path'),
    createdAt: createdAt(),
  },
  (t) => [
    index('visits_hotel_created_idx').on(t.hotelId, t.createdAt),
    uniqueIndex('visits_hotel_session_uq').on(t.hotelId, t.sessionId),
  ],
);

// ---------- 6. offers & reward codes ----------
export const offers = pgTable('offers', {
  id: id(),
  hotelId: uuid('hotel_id')
    .notNull()
    .references(() => hotels.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description'),
  terms: text('terms'),
  kind: offerKind('kind').notNull(),
  value: integer('value'), // percent for percent_off, paise for flat_off
  minNights: smallint('min_nights'),
  validForDays: integer('valid_for_days').notNull().default(180),
  trigger: offerTrigger('trigger').notNull().default('verified_review'),
  maxPerGuest: smallint('max_per_guest').notNull().default(1),
  isActive: boolean('is_active').notNull().default(true),
  startsAt: ts('starts_at'),
  endsAt: ts('ends_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const rewardCodes = pgTable(
  'reward_codes',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    offerId: uuid('offer_id')
      .notNull()
      .references(() => offers.id),
    guestId: uuid('guest_id')
      .notNull()
      .references(() => guests.id),
    code: text('code').notNull().unique(),
    reviewId: uuid('review_id').references((): AnyPgColumn => reviews.id, { onDelete: 'set null' }),
    status: codeStatus('status').notNull().default('issued'),
    issuedAt: ts('issued_at').notNull().defaultNow(),
    expiresAt: ts('expires_at'),
    redeemedAt: ts('redeemed_at'),
    redeemedBy: uuid('redeemed_by').references(() => users.id),
    redeemedStayId: uuid('redeemed_stay_id').references((): AnyPgColumn => stays.id, { onDelete: 'set null' }),
    voidReason: text('void_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('reward_codes_offer_review_uq').on(t.offerId, t.reviewId),
    index('reward_codes_hotel_status_idx').on(t.hotelId, t.status),
    index('reward_codes_guest_idx').on(t.guestId),
  ],
);

export const bookingRequests = pgTable(
  'booking_requests',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    roomTypeId: uuid('room_type_id').references(() => roomTypes.id, { onDelete: 'set null' }),
    guestId: uuid('guest_id').references(() => guests.id, { onDelete: 'set null' }),
    visitId: uuid('visit_id').references(() => visits.id, { onDelete: 'set null' }),
    sessionId: text('session_id'),
    editTokenHash: text('edit_token_hash'), // lets the same browser update its own request
    source: trafficSource('source').notNull().default('organic'),
    trackedLinkId: uuid('tracked_link_id').references(() => trackedLinks.id, { onDelete: 'set null' }),
    checkIn: date('check_in'),
    checkOut: date('check_out'),
    nights: smallint('nights'),
    adults: smallint('adults'),
    children: smallint('children'),
    quotedAmountPaise: integer('quoted_amount_paise'),
    rewardCodeId: uuid('reward_code_id').references(() => rewardCodes.id, { onDelete: 'set null' }),
    contactMethod: text('contact_method'),
    guestName: text('guest_name'),
    guestPhoneE164: text('guest_phone_e164'),
    note: text('note'),
    status: bookingReqStatus('status').notNull().default('clicked'),
    stayId: uuid('stay_id').references((): AnyPgColumn => stays.id, { onDelete: 'set null' }),
    handledBy: uuid('handled_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('booking_requests_hotel_status_idx').on(t.hotelId, t.status, t.createdAt),
    index('booking_requests_hotel_created_idx').on(t.hotelId, t.createdAt),
  ],
);

export const stays = pgTable(
  'stays',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    guestId: uuid('guest_id').references(() => guests.id, { onDelete: 'set null' }),
    bookingRef: text('booking_ref'),
    channel: bookingChannel('channel').notNull(),
    roomTypeId: uuid('room_type_id').references(() => roomTypes.id, { onDelete: 'set null' }),
    checkIn: date('check_in').notNull(),
    checkOut: date('check_out').notNull(),
    nights: smallint('nights').generatedAlwaysAs(sql`(check_out - check_in)`),
    amountPaise: integer('amount_paise'),
    bookingRequestId: uuid('booking_request_id').references((): AnyPgColumn => bookingRequests.id, {
      onDelete: 'set null',
    }),
    rewardCodeId: uuid('reward_code_id').references((): AnyPgColumn => rewardCodes.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('stays_hotel_ref_uq').on(t.hotelId, t.bookingRef),
    index('stays_hotel_checkin_idx').on(t.hotelId, t.checkIn),
    check('stays_dates_ck', sql`${t.checkOut} > ${t.checkIn}`),
  ],
);

// ---------- 4. reviews ----------
export const reviews = pgTable(
  'reviews',
  {
    id: id(),
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    guestId: uuid('guest_id').references(() => guests.id, { onDelete: 'set null' }),
    stayId: uuid('stay_id').references(() => stays.id, { onDelete: 'set null' }),
    qrCardId: uuid('qr_card_id').references(() => qrCards.id, { onDelete: 'set null' }),
    bookingRef: text('booking_ref'),
    guestDisplayName: text('guest_display_name'),
    ratingOverall: smallint('rating_overall').notNull(),
    subRatings: jsonb('sub_ratings').$type<Record<string, number>>(),
    title: text('title'),
    body: text('body'),
    stayMonth: date('stay_month'),
    whatsappOptIn: boolean('whatsapp_opt_in').notNull().default(false),
    // Guest sends "REWARD <code>" to our WhatsApp number to get the reward as a free reply.
    whatsappClaimCode: text('whatsapp_claim_code').unique(),
    whatsappClaimedAt: ts('whatsapp_claimed_at'),
    verificationStatus: verifStatus('verification_status').notNull().default('unverified'),
    verificationMethod: text('verification_method'),
    moderationStatus: modStatus('moderation_status').notNull().default('pending'),
    moderatedBy: uuid('moderated_by').references(() => users.id),
    moderatedAt: ts('moderated_at'),
    moderationNote: text('moderation_note'),
    ownerReply: text('owner_reply'),
    ownerRepliedAt: ts('owner_replied_at'),
    source: trafficSource('source'),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('reviews_rating_ck', sql`${t.ratingOverall} between 1 and 5`),
    index('reviews_hotel_mod_idx').on(t.hotelId, t.moderationStatus, t.createdAt),
    index('reviews_public_idx')
      .on(t.hotelId, t.createdAt)
      .where(sql`moderation_status = 'approved' and verification_status = 'verified'`),
    uniqueIndex('reviews_qr_card_uq').on(t.qrCardId), // one review per physical card
  ],
);

// ---------- 7. whatsapp ----------
export const whatsappTemplates = pgTable(
  'whatsapp_templates',
  {
    id: id(),
    hotelId: uuid('hotel_id').references(() => hotels.id, { onDelete: 'cascade' }), // null = platform default
    purpose: text('purpose').notNull(), // review_reward | events_digest | booking_followup
    providerTemplateName: text('provider_template_name'),
    language: text('language').notNull().default('en'),
    body: text('body').notNull(),
    variables: text('variables').array().notNull().default(sql`'{}'::text[]`),
    approvalStatus: tmplStatus('approval_status').notNull().default('draft'),
    version: integer('version').notNull().default(1),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('whatsapp_templates_lookup_idx').on(t.hotelId, t.purpose, t.isActive)],
);

export const whatsappConsents = pgTable('whatsapp_consents', {
  id: id(),
  phoneE164: text('phone_e164').notNull(),
  hotelId: uuid('hotel_id').references(() => hotels.id, { onDelete: 'set null' }),
  source: text('source').notNull(),
  reviewId: uuid('review_id').references(() => reviews.id, { onDelete: 'set null' }),
  consentText: text('consent_text'),
  createdAt: createdAt(),
});

export const whatsappMessages = pgTable(
  'whatsapp_messages',
  {
    id: id(),
    hotelId: uuid('hotel_id').references(() => hotels.id, { onDelete: 'set null' }),
    guestId: uuid('guest_id').references(() => guests.id, { onDelete: 'set null' }),
    phoneE164: text('phone_e164').notNull(),
    direction: msgDirection('direction').notNull(),
    templateId: uuid('template_id').references(() => whatsappTemplates.id, { onDelete: 'set null' }),
    templateVersion: integer('template_version'),
    renderedBody: text('rendered_body'),
    providerMessageId: text('provider_message_id').unique(),
    status: msgStatus('status').notNull(),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    reviewId: uuid('review_id').references(() => reviews.id, { onDelete: 'set null' }),
    rewardCodeId: uuid('reward_code_id').references(() => rewardCodes.id, { onDelete: 'set null' }),
    queuedAt: ts('queued_at').notNull().defaultNow(),
    sentAt: ts('sent_at'),
    deliveredAt: ts('delivered_at'),
    readAt: ts('read_at'),
    failedAt: ts('failed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('whatsapp_messages_hotel_idx').on(t.hotelId, t.createdAt),
    index('whatsapp_messages_phone_idx').on(t.phoneE164),
  ],
);

export const whatsappOptOuts = pgTable('whatsapp_opt_outs', {
  phoneE164: text('phone_e164').primaryKey(),
  optedOutAt: ts('opted_out_at').notNull().defaultNow(),
  source: text('source').notNull(), // reply_stop | admin | provider_block
  inboundMessageId: uuid('inbound_message_id').references(() => whatsappMessages.id, { onDelete: 'set null' }),
  note: text('note'),
});

export const whatsappMessageEvents = pgTable(
  'whatsapp_message_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    messageId: uuid('message_id').references(() => whatsappMessages.id, { onDelete: 'cascade' }),
    providerMessageId: text('provider_message_id'),
    event: text('event').notNull(),
    payload: jsonb('payload'),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [index('whatsapp_message_events_msg_idx').on(t.messageId)],
);

// ---------- 8. local events ----------
export const events = pgTable(
  'events',
  {
    id: id(),
    title: text('title').notNull(),
    description: text('description'),
    category: text('category'),
    startsAt: ts('starts_at').notNull(),
    endsAt: ts('ends_at'),
    venueName: text('venue_name'),
    address: text('address'),
    city: text('city'),
    latitude: numeric('latitude', { precision: 9, scale: 6 }),
    longitude: numeric('longitude', { precision: 9, scale: 6 }),
    url: text('url'),
    imageUrl: text('image_url'),
    priceText: text('price_text'),
    source: text('source').notNull(),
    sourceEventId: text('source_event_id'),
    extractionConfidence: numeric('extraction_confidence', { precision: 3, scale: 2 }),
    dedupeHash: text('dedupe_hash').notNull().unique(),
    // Set for events a hotel's staff typed in by hand; only that hotel may edit them.
    createdByHotelId: uuid('created_by_hotel_id').references(() => hotels.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('events_starts_idx').on(t.startsAt)],
);

export const hotelEvents = pgTable(
  'hotel_events',
  {
    hotelId: uuid('hotel_id')
      .notNull()
      .references(() => hotels.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    distanceKm: numeric('distance_km', { precision: 6, scale: 2 }),
    visibility: evVisibility('visibility').notNull().default('auto'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.hotelId, t.eventId] })],
);

export const eventFetchRuns = pgTable('event_fetch_runs', {
  id: id(),
  hotelId: uuid('hotel_id').references(() => hotels.id, { onDelete: 'cascade' }),
  source: text('source').notNull(),
  startedAt: ts('started_at').notNull().defaultNow(),
  finishedAt: ts('finished_at'),
  status: text('status').notNull().default('running'),
  eventsFound: integer('events_found'),
  eventsNew: integer('events_new'),
  error: text('error'),
});

// ---------- infrastructure ----------
/** Fixed-window rate limit counters. Keys are HMAC-hashed (no raw emails/IPs stored). */
export const rateLimits = pgTable('rate_limits', {
  key: text('key').primaryKey(),
  windowStart: ts('window_start').notNull().defaultNow(),
  count: integer('count').notNull().default(0),
});
