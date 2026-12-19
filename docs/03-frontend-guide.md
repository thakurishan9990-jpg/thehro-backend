# Thehro backend — guide for the frontend

This is how the guest site (Next.js on Vercel) and the owner dashboard talk to the API.
The full route list is in `docs/02-api-routes.md`; this page explains the flows and shows example payloads.

## Basics

- **Base URL**
  - Production: `https://<project-ref>.supabase.co/functions/v1/api`
  - Local: `http://localhost:8787`
  - Every path below starts with `/v1` except `/r/:code` and `/webhooks/*`.
- **JSON everywhere.** Errors always look like this:
  ```json
  { "error": { "code": "validation_failed", "message": "…", "fields": { "phone": ["…"] } } }
  ```
  `fields` is only present on 422.
- **Error codes you should handle:**
  - `401 unauthorized`: log in again
  - `403 forbidden`
  - `404 not_found`
  - `409`: conflict (e.g. `card_used`)
  - `422 validation_failed`
  - `429 rate_limited`: show "try again in a few minutes"
- **Money** is always an integer in **paise** (`350000` = ₹3,500). Format it on the client.
- **Times** are ISO-8601 UTC strings. Show them in the hotel's `timezone` (from the hotel payload).
- **Phone numbers** are E.164 (`+919812345678`). Normalise Indian 10-digit input to `+91…` before sending.
- **Cookies (dashboard only).**
  - Login sets an httpOnly cookie `thehro_session`. Send requests with `credentials: 'include'`.
  - In production the cookie is `SameSite=None; Secure`. The dashboard's origin must be listed in the API's `CORS_ORIGINS`.
- **Guest pages are public.** They need no cookie. Cache them with ISR and rely on revalidation (below).

## Guest site flows

### 1. Hotel page `/h/[slug]`
`GET /v1/public/hotels/:slug` returns:
- hotel profile, address, contact, UPI ID, times, house rules, policies, perks
- amenities
- active room types, with `basePricePaise`, `directPricePaise` and photos

Only `active` hotels are returned; anything else is a 404.

Optional extra sections:
- `GET /v1/public/hotels/:slug/reviews?limit=10&cursor=…`
  - Only approved and verified reviews are returned. Guest names come as first name only.
  - Paging: keep passing `nextCursor` until it is `null`.
- `GET /v1/public/hotels/:slug/events?days=14`
  - Returns `{ items: [{ id, title, description, category, startsAt, endsAt, venueName, address, city, url, imageUrl, priceText, distanceKm, featured }] }`.
  - The list is already sorted by `startsAt`. Put `featured: true` items first if you want them highlighted.
  - The response is cacheable for 10 minutes.

### 2. Attribution: call once per browser session on landing
Create a random `sessionId` (≥ 8 chars) and keep it in `sessionStorage`. Then:
```http
POST /v1/public/hotels/deodar-view/visits
{ "sessionId": "k3j4h5g6f7d8", "trackedLinkCode": "<?tl= query value, if any>", "src": "<?src= value>",
  "utmSource": "…", "utmMedium": "…", "utmCampaign": "…", "referrer": "<document.referrer>", "landedPath": "/h/deodar-view" }
```
- **Response.** The first call per session returns 201 `{ id, source }`. Later calls return 200 `{ duplicate: true }`; the first landing wins.
- **`source`** is one of `qr | whatsapp | organic | …`. You don't need to act on it.
- **Tracked links.**
  - WhatsApp messages and printed links point at `<API>/r/<code>`.
  - That URL redirects to the hotel page with `?tl=<code>` (and `?code=` for reward links).
  - Pass `tl` as `trackedLinkCode`.

### 3. QR card → review page `/c/[code]`
The printed card's QR opens `<FRONTEND_BASE_URL>/c/<code>`.

**Step 1: check the card.** Call `GET /v1/public/cards/:code`. This also counts the scan.
```json
{ "code": "K7P2Q9XM", "hotel": { "slug": "deodar-view", "name": "Deodar View" }, "canReview": true, "reason": null }
```
- If `canReview` is false, `reason` is `already_reviewed` or `card_void`. Show a friendly message.
- An unknown code returns 404.

**Step 2: submit the review.**
```http
POST /v1/public/hotels/deodar-view/reviews
{ "cardCode": "K7P2Q9XM", "ratingOverall": 5,
  "subRatings": { "cleanliness": 5, "staff": 5, "location": 4, "value": 4, "comfort": 5, "food": 4 },
  "title": "Lovely stay", "body": "…", "guestName": "Asha Verma", "stayMonth": "2026-12",
  "phone": "+919812345678", "whatsappOptIn": true, "sessionId": "k3j4h5g6f7d8" }
```
- **Required fields:** only `ratingOverall` (1–5). `phone` is required when `whatsappOptIn` is true.
- **Consent text.** Show this exact text next to the opt-in checkbox (it is stored with the consent):
  > Send me my reward code and occasional offers from this hotel on WhatsApp. Reply STOP anytime to opt out.
- **Without a card.** Guests without a card can send `bookingRef` instead of `cardCode`. A match against an imported stay verifies the review; otherwise staff verify it later.
- **Response (201):**
  ```json
  { "id": "…", "verified": true, "rewardOnWhatsapp": false, "message": "Thank you! …",
    "whatsappClaim": { "url": "https://wa.me/15551234567?text=REWARD%20K7P2Q9XM", "text": "REWARD K7P2Q9XM" } }
  ```
  Show `message`. The reward code arrives on WhatsApp; you never receive it here.
- **"Get my code on WhatsApp" button.** When `whatsappClaim` is not null, show a big button that opens `whatsappClaim.url`.
  - It opens WhatsApp with `REWARD <code>` already typed. The guest only presses send.
  - The server replies on WhatsApp with the reward. Because the guest wrote first, this reply is free.
  - If the review is not verified yet, the guest gets a "we're checking" reply, and the code follows once staff verify it.
  - The guest doesn't need to fill in phone or opt-in on the form for this; sending the message is the opt-in.
  - `whatsappClaim` is null when the server is in paid template mode or has no WhatsApp number set up.
- **Errors:**
  - `409 card_used`
  - `422 card_invalid`
  - `429` after too many reviews from one connection

**Rating does not change the reward.** Every verified review gets the reward, whatever the rating. Don't build UI that hints otherwise. Asking only happy guests for reviews ("review gating") breaks Google's and the OTAs' rules.

### 4. Reward code on the hotel page
WhatsApp reward links land on `/h/[slug]?code=DEOD-7K4P-Q2#book`. Before showing it, validate the code:

`GET /v1/public/hotels/:slug/reward-codes/:code`

```json
{ "valid": true, "reason": null, "offer": { "title": "10% off your next direct stay", "terms": "…", "minNights": 2 }, "expiresAt": "…" }
```
`reason` is `not_found | redeemed | expired | void` when the code is not valid. Dashes and case don't matter.

### 5. "Book direct" request
When the guest presses Book direct (WhatsApp / call / UPI / form):
```http
POST /v1/public/hotels/deodar-view/booking-requests
{ "sessionId": "k3j4h5g6f7d8", "roomTypeId": "…", "checkIn": "2027-01-10", "checkOut": "2027-01-12",
  "adults": 2, "children": 0, "rewardCode": "DEOD7K4PQ2", "contactMethod": "whatsapp", "submit": false }
→ 201 { "id": "…", "editToken": "…", "status": "clicked", "nights": 2, "quotedAmountPaise": 700000 }
```
- **Quote.** `quotedAmountPaise` = nights × the room's direct price (or base price if there is no direct price). The reward discount is not applied in this number.
- **editToken.** Keep it in `sessionStorage`. The same browser can then add details or submit:
  ```http
  PATCH /v1/public/booking-requests/:id
  x-edit-token: <editToken>
  { "guestName": "Asha", "phone": "+919812345678", "note": "Late arrival", "submit": true }
  ```
  - `409 locked` means the hotel has already picked it up.
- **Invalid reward code.** It returns `422 reward_code_invalid`. Drop the code and retry, or show the message.
- **Staff take it from here.** They see the request in the dashboard and confirm it into a stay.

## Revalidation: you implement this
Whenever content changes, the API calls the frontend so ISR pages update within seconds:
```http
POST <FRONTEND_REVALIDATE_URL>
x-revalidate-secret: <FRONTEND_REVALIDATE_SECRET>
{ "slugs": ["deodar-view"] }
```
- **What changes trigger it:** hotel, rooms, photos, amenities, offers, reviews moderation, local events.
- **What to do:** check the secret, then call `revalidatePath('/h/' + slug)` for each slug. Reply 200.
- **Setup:** set the same secret on both sides as an environment variable. Never put it in client code.

## Owner / staff dashboard

### Auth
- `POST /v1/auth/login { email, password }` sets the cookie.
- `GET /v1/auth/me` returns the user, `isPlatformAdmin`, and `hotels: [{ id, slug, name, role }]`. Use it to build the hotel switcher.
- `role` is `owner` or `staff`. Owners can do everything; staff can do day-to-day work. See the permission matrix in `02-api-routes.md`. Hide owner-only buttons for staff; the API also enforces it (403).
- **Invitations:**
  1. The invite link opens `/invite/[token]`.
  2. Call `GET /v1/auth/invitations/:token` for a preview.
  3. Call `POST …/accept` with `{ fullName, password }` for new users. An existing logged-in user sends `{}`.
- **Password reset:**
  1. `POST /v1/auth/password/forgot { email }` always answers 202.
  2. `POST /v1/auth/password/reset { token, password }`.
  3. Resets log out every session.

### Home screen
Call `GET /v1/admin/hotels/:hotelId/dashboard?from=2026-12-01&to=2026-12-31`. If you leave out `from` and `to`, you get this month in the hotel's time zone. The response contains:
- **bookings:** by channel, direct vs OTA, and `directShare` (the headline number)
- **booking requests** and their conversion
- **reviews:** pending moderation and average ratings
- **reward codes:** issued, redeemed and redemption %
- **WhatsApp:** delivery and read rates
- **traffic:** by source, plus QR scans

For charts and roll-ups:
- `GET …/metrics/timeseries?interval=day|week|month&from&to`: direct vs OTA over time.
- `GET …/metrics/funnel`: visits → "book direct" clicks → submitted → confirmed, per traffic source (QR / WhatsApp / organic).
- `GET /v1/admin/dashboard`: the roll-up across all hotels the user owns.

### Lists
All lists page the same way: `?limit=50&cursor=…` returns `{ items, nextCursor }`.

### Photos
Photo upload is owner-only.
1. `POST …/media/upload-url { contentType, roomTypeId? }` returns `{ uploadUrl, storageKey }`.
2. `PUT` the file to `uploadUrl`.
3. `POST …/media { storageKey, … }` registers it.

### Local events (owner settings + list)
- **Turning it on:**
  - The owner adds pages that list local events (tourism board, venue calendars) with `PATCH /v1/admin/hotels/:hotelId { "eventSourceUrls": ["https://…"], "eventRadiusKm": 30 }`.
  - The limits are 10 URLs, each public http(s).
- **When pages are read:** the server reads them with AI every few days. `POST …/events/refresh` (owner) reads them now; it returns 202 and the work runs in the background.
- **Run history:** `GET …/events/runs` shows each source's status and errors.
- **Managing the list:**
  - `GET …/events?days=30` lists upcoming events, hidden ones included.
  - `PATCH …/events/:id { "visibility": "featured" | "hidden" | "auto" }`
  - Fetched events can't be edited, only featured or hidden.
- **Events added by hand** (staff can do this):
  - Create with `POST …/events`:
    ```json
    { "title": "Bonfire night", "category": "culture", "startsAt": "2027-01-14T19:30", "venueName": "Hotel lawn", "priceText": "Free for guests" }
    ```
  - `startsAt` accepts:
    - `YYYY-MM-DD` (all day)
    - `YYYY-MM-DDTHH:MM` in the hotel's local time
    - an ISO time with offset
  - These events can be edited with `PATCH` and deleted with `DELETE`.
