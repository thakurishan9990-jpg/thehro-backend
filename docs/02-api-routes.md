# Thehro backend — API route list (v0.1, for review)

Status: **APPROVED 2026-12-18** — being implemented route group by route group (see TASKS.md).
Base: `https://<project-ref>.supabase.co/functions/v1/api/v1` (Supabase Edge Function `api`; a custom domain can be put in front later). JSON in/out, validated with Zod. Errors: `{ error: { code, message, fields? } }`.
Lists are cursor-paginated (`?cursor=&limit=`).

Roles: **P** = public (no login) · **S** = staff · **O** = owner · **A** = platform admin.
Owner can do everything staff can. All `/admin/hotels/:hotelId/...` routes check membership of that hotel.

## Public (called by the guest-facing Next.js site)
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/public/hotels/:slug` | P | Full page payload: profile, rooms (+photos, amenities, prices), gallery, amenities, house rules, perks, active offer, rating summary |
| GET | `/public/hotels/:slug/reviews` | P | Approved + verified reviews, paginated |
| GET | `/public/hotels/:slug/events?days=7` | P | Upcoming local events (non-hidden) |
| GET | `/public/cards/:code` | P | Validate a QR card → hotel slug + whether review is still allowed |
| POST | `/public/hotels/:slug/visits` | P | Record a landing (session id, source, utm, tracked link) |
| POST | `/public/hotels/:slug/reviews` | P | Submit review (ratings, text, booking ref, card code, phone, WhatsApp opt-in). Rate-limited |
| POST | `/public/hotels/:slug/booking-requests` | P | "Book direct" click/submit (dates, nights, room type, source, optional reward code) |
| PATCH | `/public/booking-requests/:id` | P* | Update a request from the same session (clicked → submitted). *Session-token bound |
| GET | `/public/hotels/:slug/reward-codes/:code` | P | Check a reward code is valid for this hotel (shows offer, not guest data) |
| GET | `/r/:code` | P | Tracked short link: logs and 302-redirects to the frontend page |

## Webhooks
| Method | Path | Purpose |
|---|---|---|
| GET | `/webhooks/whatsapp` | Provider verification handshake |
| POST | `/webhooks/whatsapp` | Delivery statuses + inbound messages (STOP/UNSUBSCRIBE → opt-out). Signature-verified |

## Auth
| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/login` | Email + password → httpOnly session cookie |
| POST | `/auth/logout` | Revoke session |
| GET | `/auth/me` | Current user + hotels + role per hotel |
| POST | `/auth/password/forgot` · `/auth/password/reset` | Reset flow |
| GET | `/auth/invitations/:token` | Preview an invite (hotel, role, whether account exists) |
| POST | `/auth/invitations/:token/accept` | Accept staff/owner invite, set password |

## Admin — hotels & content (the "edit without redeploying" part)
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/admin/hotels` | S | Hotels I belong to (all for A) |
| POST | `/admin/hotels` | A | Create hotel (Thehro team onboards properties; optional `ownerUserId`) |
| GET | `/admin/hotels/:hotelId` | S | Full editable profile |
| PATCH | `/admin/hotels/:hotelId` | O | Update profile, address, contact, times, house rules, policies, perks, status (publish/unpublish) |
| PUT | `/admin/hotels/:hotelId/amenities` | O | Replace hotel amenity list (ordered) |
| GET | `/admin/amenities` | S | Amenity catalogue |
| POST | `/admin/hotels/:hotelId/media/upload-url` | O | Signed upload URL for a photo |
| POST | `/admin/hotels/:hotelId/media` | O | Register uploaded photo (hotel gallery or room type) |
| GET | `/admin/hotels/:hotelId/media` | S | All photos |
| PUT | `/admin/hotels/:hotelId/media/order` | O | Reorder one group (gallery or one room); first = cover |
| PATCH · DELETE | `/admin/hotels/:hotelId/media/:mediaId` | O | Edit alt/caption · remove |
| GET · POST | `/admin/hotels/:hotelId/room-types` | S · O | List · create |
| GET · PATCH · DELETE | `/admin/hotels/:hotelId/room-types/:id` | S · O · O | Read · update (price, capacity, amenities, status) · archive |
| PUT | `/admin/hotels/:hotelId/room-types/order` | O | Set room display order |

Every content write calls the frontend's revalidation endpoint so the live site updates within seconds.

**Frontend contract (for the Claude Design / Next.js side):** implement
`POST <FRONTEND_REVALIDATE_URL>` accepting `{ "slugs": ["deodar-view"] }` with header
`x-revalidate-secret: <FRONTEND_REVALIDATE_SECRET>`, and call `revalidatePath('/h/' + slug)` for each.
Prices are integer **paise** (`350000` = ₹3,500). Photos: `url` is a ready-to-use public URL.

## Admin — reviews
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/admin/hotels/:hotelId/reviews?moderation=pending&verification=` | S | Moderation queue / search |
| PATCH | `/admin/hotels/:hotelId/reviews/:id` | S | Approve / hide / set verification / note |
| POST | `/admin/hotels/:hotelId/reviews/bulk` | S | Bulk approve / hide |
| PUT | `/admin/hotels/:hotelId/reviews/:id/reply` | O | Public owner reply |

## Admin — stays, booking requests, QR cards
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET · POST | `/admin/hotels/:hotelId/stays` | S | List · add stay (any channel, incl. OTA) |
| POST | `/admin/hotels/:hotelId/stays/import` | O | CSV import of OTA/PMS bookings |
| PATCH | `/admin/hotels/:hotelId/stays/:id` | S | Edit |
| GET | `/admin/hotels/:hotelId/booking-requests?status=` | S | Direct-booking inbox |
| PATCH | `/admin/hotels/:hotelId/booking-requests/:id` | S | Mark contacted / confirmed (creates stay) / cancelled |
| POST | `/admin/hotels/:hotelId/qr-cards/batches` | O | Generate N card codes |
| GET | `/admin/hotels/:hotelId/qr-cards` | S | List / status |
| GET | `/admin/hotels/:hotelId/qr-cards/batches/:label/export` | O | Print-ready CSV / PDF of QR codes |
| PATCH | `/admin/hotels/:hotelId/qr-cards/:id` | S | Link to stay at checkout / void |

## Admin — offers & reward codes
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET · POST | `/admin/hotels/:hotelId/offers` | S · O | List · create |
| PATCH · DELETE | `/admin/hotels/:hotelId/offers/:id` | O | Update · deactivate |
| GET | `/admin/hotels/:hotelId/reward-codes?status=` | S | Issued codes |
| GET | `/admin/hotels/:hotelId/reward-codes/lookup?code=` | S | Front-desk lookup |
| POST | `/admin/hotels/:hotelId/reward-codes` | O | Issue manually to a phone number |
| POST | `/admin/hotels/:hotelId/reward-codes/:id/redeem` | S | Mark redeemed (optionally link stay) |
| POST | `/admin/hotels/:hotelId/reward-codes/:id/void` | O | Void with reason |

## Admin — WhatsApp
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET · POST | `/admin/hotels/:hotelId/whatsapp/templates` | S · O | List · create |
| PATCH | `/admin/hotels/:hotelId/whatsapp/templates/:id` | O | Edit text (new version) |
| POST | `/admin/hotels/:hotelId/whatsapp/templates/:id/preview` | S | Render with sample data |
| POST | `/admin/hotels/:hotelId/whatsapp/templates/:id/test` | O | Send test to own number |
| GET | `/admin/hotels/:hotelId/whatsapp/messages?status=&phone=` | S | Message log |
| GET | `/admin/hotels/:hotelId/whatsapp/messages/:id` | S | Message + raw status events |
| POST | `/admin/hotels/:hotelId/whatsapp/messages/:id/retry` | O | Retry a failed send (opt-out re-checked) |
| GET | `/admin/whatsapp/opt-outs?phone=` | S | Check suppression list |
| POST | `/admin/whatsapp/opt-outs` | S | Manually suppress a number |
| DELETE | `/admin/whatsapp/opt-outs/:phone` | A | Remove only on guest's fresh explicit opt-in (audited) |

## Admin — local events
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/admin/hotels/:hotelId/events?days=30` | S | Upcoming events linked to the hotel (incl. hidden) |
| POST | `/admin/hotels/:hotelId/events` | S | Add an event by hand |
| PATCH | `/admin/hotels/:hotelId/events/:eventId` | S | Feature / hide any event; edit fields of hand-added events only |
| DELETE | `/admin/hotels/:hotelId/events/:eventId` | S | Delete a hand-added event (fetched ones can only be hidden) |
| POST | `/admin/hotels/:hotelId/events/refresh` | O | Read the hotel's event source pages now (202, runs in background) |
| GET | `/admin/hotels/:hotelId/events/runs` | O | Fetch-job history & errors |

Event sources are set on the hotel: `PATCH /admin/hotels/:hotelId { eventSourceUrls: [...], eventRadiusKm }` (owner).

## Internal (Supabase pg_cron only; header `x-cron-secret: <CRON_SECRET>`)
| Method | Path | Schedule | Purpose |
|---|---|---|---|
| POST | `/internal/cron/daily` | daily | Expire reward codes and stale booking requests, prune rate-limit rows, close crashed event runs |
| POST | `/internal/cron/events` | hourly | Re-read event sources of a few hotels that are due (`EVENTS_REFRESH_HOURS`, `EVENTS_HOTELS_PER_RUN`) |

## Admin — team
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/admin/hotels/:hotelId/members` | O | Team list |
| POST | `/admin/hotels/:hotelId/invitations` | O | Invite by email with role (returns invite link to share) |
| DELETE | `/admin/hotels/:hotelId/invitations/:id` | O | Cancel a pending invite |
| PATCH · DELETE | `/admin/hotels/:hotelId/members/:userId` | O | Change role · remove (can't remove last owner) |
| GET | `/admin/hotels/:hotelId/audit-log` | O | Change history |

## Admin — dashboard
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/admin/hotels/:hotelId/dashboard?from=&to=` | S | One call for the home screen: bookings this period (direct/OTA), pending reviews, codes issued vs redeemed, WhatsApp sent/delivered/read/failed, direct vs OTA ratio, avg rating |
| GET | `/admin/hotels/:hotelId/metrics/funnel?from=&to=&groupBy=source` | S | Visits → requests → confirmed, by source (QR / WhatsApp / organic) |
| GET | `/admin/hotels/:hotelId/metrics/timeseries?metric=&interval=week` | S | Charts |
| GET | `/admin/dashboard?from=&to=` | O | Roll-up across all my hotels |

## Permission matrix (summary)
| Action | Staff | Owner |
|---|---|---|
| View dashboard, reviews, bookings, messages | ✓ | ✓ |
| Moderate reviews, redeem codes, handle booking requests, add stays | ✓ | ✓ |
| Edit hotel / rooms / photos / offers / templates | – | ✓ |
| Manage team, CSV import, QR batches, void codes | – | ✓ |
