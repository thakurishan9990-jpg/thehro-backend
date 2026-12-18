# Thehro backend — database schema proposal (v0.1, for review)

Status: **APPROVED 2026-12-18** — implemented in `src/db/schema.ts`. Added after approval: `hotels.upi_vpa` / `upi_payee_name` (UPI ID kept in DB, decided by owner). Postgres 15+, written to be portable
(no provider-specific features), so it runs the same on Supabase, Neon or RDS.

## Conventions
- Primary keys: `uuid` (generated with `gen_random_uuid()`).
- Every table has `created_at timestamptz default now()`; mutable tables also `updated_at`.
- Money is stored as **integer paise** (`*_paise int`), currency `INR` per hotel.
- Phone numbers stored normalised to **E.164** (`+919876543210`).
- Every hotel-owned row carries `hotel_id` → all admin queries are scoped by it (multi-tenant by hotel).
- Status fields are Postgres enums (listed inline below).
- Soft delete via `status = 'archived'` for hotels / room types (reviews, codes and messages must never disappear from history).

---

## 1. Accounts & access

```sql
users (
  id uuid pk,
  email citext unique not null,
  password_hash text not null,          -- argon2id
  full_name text,
  phone_e164 text,
  is_platform_admin bool default false, -- you (Thehro team), sees all hotels
  last_login_at timestamptz,
  disabled_at timestamptz
)

hotel_members (                         -- one user can belong to many hotels
  hotel_id uuid fk hotels,
  user_id uuid fk users,
  role member_role not null,            -- 'owner' | 'staff'
  primary key (hotel_id, user_id)
)

invitations (
  id uuid pk, hotel_id fk, email citext, role member_role,
  token_hash text unique, invited_by fk users,
  expires_at timestamptz, accepted_at timestamptz
)

auth_sessions (                          -- server-side sessions, httpOnly cookie
  id uuid pk, user_id fk, token_hash text unique,
  user_agent text, ip inet, expires_at timestamptz, revoked_at timestamptz
)

password_resets ( id, user_id, token_hash unique, expires_at, used_at )

audit_log (                              -- who changed what in the admin
  id bigserial pk, hotel_id fk null, actor_user_id fk null,
  action text,                           -- 'room_type.update', 'review.hide', ...
  entity_type text, entity_id uuid,
  diff jsonb, created_at
)
```

## 2. Hotels, rooms, media

```sql
hotels (
  id uuid pk,
  slug text unique not null,             -- /h/deodar-view
  name text not null,
  tagline text, description text,
  status hotel_status default 'draft',   -- 'draft' | 'active' | 'archived'
  address_line1, address_line2, locality, city, state, postal_code text,
  country_code char(2) default 'IN',
  latitude numeric(9,6), longitude numeric(9,6),   -- used for local events
  timezone text default 'Asia/Kolkata',
  currency char(3) default 'INR',
  contact_phone_e164 text, whatsapp_phone_e164 text, contact_email citext,
  check_in_time time, check_out_time time,
  house_rules text[] default '{}',       -- ordered list of short rules
  policies jsonb default '{}',           -- cancellation, pets, ids etc. (free-form keys)
  direct_booking_perks jsonb default '[]', -- "why book direct" bullets, editable
  map_url text,
  seo_title text, seo_description text
)

amenities (                              -- global catalogue, so filtering/icons are consistent
  id uuid pk, code text unique,          -- 'wifi', 'parking', 'mountain_view'
  label text, icon text,
  scope amenity_scope                    -- 'hotel' | 'room' | 'both'
)
hotel_amenities     ( hotel_id fk, amenity_id fk, note text, sort_order int, pk(hotel_id, amenity_id) )
room_type_amenities ( room_type_id fk, amenity_id fk, sort_order int, pk(room_type_id, amenity_id) )

room_types (
  id uuid pk, hotel_id fk not null,
  slug text, name text not null, description text,
  base_price_paise int not null,         -- per night, before direct-booking discount
  direct_price_paise int,                -- optional "book direct" price shown on cards
  max_adults smallint, max_children smallint,
  bed_type text, size_sqft int,
  inventory_count smallint,              -- how many physical rooms of this type
  status room_status default 'active',   -- 'active' | 'hidden' | 'archived'
  sort_order int,
  unique (hotel_id, slug)
)

media (                                  -- photos for hotel gallery and room cards
  id uuid pk, hotel_id fk not null,
  room_type_id fk null,                  -- null = hotel gallery photo
  storage_key text not null,             -- object-storage path; URL built at read time
  alt_text text, caption text,
  width int, height int,
  is_cover bool default false,
  sort_order int
)
```

## 3. Guests, stays, QR cards

```sql
guests (                                 -- global, keyed by phone: one person across all hotels
  id uuid pk,
  phone_e164 text unique,                -- nullable: anonymous reviews allowed
  name text, email citext,
  first_seen_at timestamptz
)

stays (                                  -- actual stays, incl. OTA ones → gives direct vs OTA ratio
  id uuid pk, hotel_id fk, guest_id fk null,
  booking_ref text,                      -- OTA / internal reference
  channel booking_channel not null,      -- 'direct' | 'booking_com' | 'mmt' | 'goibibo' | 'agoda' | 'airbnb' | 'walk_in' | 'other_ota'
  room_type_id fk null,
  check_in date, check_out date, nights smallint generated,
  amount_paise int,
  booking_request_id fk null,            -- set when a direct request converted into this stay
  reward_code_id fk null,                -- code redeemed on this stay
  created_by fk users,                   -- staff entry / CSV import
  unique (hotel_id, booking_ref)
)

qr_cards (                               -- the physical checkout cards
  id uuid pk, hotel_id fk,
  code text unique not null,             -- short, unguessable, printed in the QR URL
  batch_label text,
  stay_id fk null,                       -- staff can link the card to a stay at checkout
  status qr_status default 'unassigned', -- 'unassigned' | 'issued' | 'used' | 'void'
  issued_at, first_scanned_at, scan_count int default 0
)
```

## 4. Reviews & moderation

```sql
reviews (
  id uuid pk, hotel_id fk not null,
  guest_id fk null, stay_id fk null, qr_card_id fk null,
  booking_ref text,                      -- as typed by the guest
  guest_display_name text,
  rating_overall smallint check (1..5) not null,
  sub_ratings jsonb,                     -- {"cleanliness":5,"staff":4,"location":5,"value":4}
  title text, body text,
  stay_month date,                       -- "stayed in Oct 2026"
  whatsapp_opt_in bool default false,
  verification_status verif_status default 'unverified', -- 'unverified' | 'verified' | 'rejected'
  verification_method text,              -- 'qr_card' | 'booking_ref_match' | 'staff'
  moderation_status mod_status default 'pending',          -- 'pending' | 'approved' | 'hidden'
  moderated_by fk users, moderated_at timestamptz, moderation_note text,
  owner_reply text, owner_replied_at timestamptz,
  source traffic_source,                 -- see §5
  ip_hash text, user_agent text          -- abuse/rate-limit only; raw IP not stored
)
-- Only verified + approved reviews are public. Verified review with opt-in → reward + WhatsApp job.
```

## 5. Direct-booking tracking & conversion

```sql
-- enum traffic_source: 'qr_scan' | 'whatsapp' | 'organic' | 'google' | 'social' | 'other'

tracked_links (                          -- every QR card / WhatsApp message gets a short link
  id uuid pk, hotel_id fk,
  code text unique,                      -- thehro.in/r/<code>
  source traffic_source,
  campaign text,                         -- 'review_reward', 'events_digest', ...
  guest_id fk null, whatsapp_message_id fk null, qr_card_id fk null,
  target_path text                       -- where it redirects on the frontend
)

visits (                                 -- landings on a hotel page (one per browser session)
  id uuid pk, hotel_id fk,
  session_id text,                       -- random id set by frontend in a cookie
  source traffic_source, tracked_link_id fk null,
  utm_source, utm_medium, utm_campaign text,
  referrer text, landed_path text,
  created_at
)

booking_requests (                       -- "Book direct" submissions / clicks
  id uuid pk, hotel_id fk, room_type_id fk null,
  guest_id fk null, visit_id fk null,
  session_id text, source traffic_source, tracked_link_id fk null,
  check_in date, check_out date, nights smallint,
  adults smallint, children smallint,
  quoted_amount_paise int,
  reward_code_id fk null,                -- code the guest entered
  contact_method text,                   -- 'whatsapp' | 'call' | 'upi_page'
  status booking_req_status default 'clicked',
      -- 'clicked' | 'submitted' | 'contacted' | 'confirmed' | 'cancelled' | 'expired'
  stay_id fk null,                       -- filled when confirmed
  handled_by fk users
)
-- Funnel per source: visits → booking_requests(submitted) → booking_requests(confirmed)/stays(channel=direct)
```

## 6. Offers & reward codes

```sql
offers (
  id uuid pk, hotel_id fk,
  title text,                            -- "Free breakfast on your next direct stay"
  description text, terms text,
  kind offer_kind,                       -- 'percent_off' | 'flat_off' | 'freebie' | 'upgrade'
  value int,                             -- % or paise; null for freebie
  min_nights smallint, valid_for_days int default 180,
  trigger offer_trigger default 'verified_review', -- 'verified_review' | 'manual'
  max_per_guest smallint default 1,
  is_active bool, starts_at, ends_at
)

reward_codes (
  id uuid pk, hotel_id fk, offer_id fk, guest_id fk not null,
  code text unique not null,             -- e.g. DEOD-7K4P-Q2 (no ambiguous chars)
  review_id fk null,                     -- the review that earned it
  status code_status default 'issued',   -- 'issued' | 'redeemed' | 'expired' | 'void'
  issued_at, expires_at,
  redeemed_at, redeemed_by fk users, redeemed_stay_id fk null,
  void_reason text,
  unique (offer_id, review_id)           -- one code per review, idempotent retries
)
```

## 7. WhatsApp

```sql
whatsapp_templates (
  id uuid pk,
  hotel_id fk null,                      -- null = platform default template
  purpose text,                          -- 'review_reward' | 'events_digest' | 'booking_followup'
  provider_template_name text,           -- name approved with WhatsApp/Meta
  language text default 'en',
  body text,                             -- with {{hotel_name}}, {{code}}, {{offer}}, {{link}}
  variables text[],
  approval_status tmpl_status,           -- 'draft' | 'submitted' | 'approved' | 'rejected'
  version int, is_active bool
)

whatsapp_consents (                      -- proof of opt-in (who, when, where)
  id uuid pk, phone_e164 text, hotel_id fk null,
  source text,                           -- 'review_form' | 'booking_form' | 'admin'
  review_id fk null, consent_text text, created_at
)

whatsapp_opt_outs (                      -- global suppression list, checked before EVERY send
  phone_e164 text pk,
  opted_out_at timestamptz,
  source text,                           -- 'reply_stop' | 'admin' | 'provider_block'
  inbound_message_id fk null, note text
)

whatsapp_messages (                      -- log of every message, in and out
  id uuid pk, hotel_id fk null, guest_id fk null,
  phone_e164 text, direction msg_direction, -- 'outbound' | 'inbound'
  template_id fk null, template_version int,
  rendered_body text,
  provider_message_id text unique,
  status msg_status,                     -- 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'suppressed_opt_out'
  error_code text, error_message text,
  review_id fk null, reward_code_id fk null,
  queued_at, sent_at, delivered_at, read_at, failed_at
)

whatsapp_message_events (                -- raw webhook status callbacks, for troubleshooting
  id bigserial pk, message_id fk null, provider_message_id text,
  event text, payload jsonb, received_at
)
```

## 8. Local events

```sql
events (                                 -- deduplicated across hotels in the same area
  id uuid pk,
  title text, description text, category text,
  starts_at timestamptz, ends_at timestamptz,
  venue_name text, address text, city text,
  latitude numeric(9,6), longitude numeric(9,6),
  url text, image_url text, price_text text,
  source text, source_event_id text,     -- where it came from
  extraction_confidence numeric(3,2),    -- from the AI extraction step
  dedupe_hash text unique
)

hotel_events (
  hotel_id fk, event_id fk,
  distance_km numeric(6,2),
  visibility ev_visibility default 'auto', -- 'auto' | 'featured' | 'hidden' (staff override)
  primary key (hotel_id, event_id)
)

event_fetch_runs ( id, hotel_id fk null, source text, started_at, finished_at,
                   status text, events_found int, events_new int, error text )
```

## 9. Background jobs
Job queue lives **in the same Postgres** (pg-boss) — no Redis to run or pay for.
Jobs: `send_review_reward`, `send_whatsapp`, `fetch_events_for_hotel` (daily),
`expire_reward_codes` (daily), `expire_booking_requests` (daily), `revalidate_frontend`.

## Key flows this schema supports
1. **QR scan** → `/r/:code` → `visits` (source=qr_scan) → review form.
2. **Review submit** → `reviews` (pending) + `guests` upsert + `whatsapp_consents`.
   Verified if the QR card code is valid & unused (or booking_ref matches a `stays` row).
3. **Verified + opted in + not in `whatsapp_opt_outs`** → `reward_codes` row → `whatsapp_messages` queued → sent.
4. **Guest taps link in WhatsApp** → `tracked_links` (source=whatsapp) → `visits` → `booking_requests`.
5. **Staff confirms** → `stays` (channel=direct, reward_code redeemed).
6. **Dashboard**: direct vs OTA ratio from `stays.channel`; funnel from `visits`/`booking_requests`;
   codes issued vs redeemed from `reward_codes`; delivery stats from `whatsapp_messages`.
