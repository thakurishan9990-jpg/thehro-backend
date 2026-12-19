# Thehro backend — task list

_Last updated: 2026-12-19_

## Decisions (locked)
- DB + photo storage: **Supabase** (used as plain Postgres + S3-style storage, to stay portable)
- Hosting (changed 2026-12-19, no paid Railway plan): **API on Supabase Edge Functions** (free, same project as DB + photos); **frontend stays on Vercel**. Scheduled jobs via Supabase's built-in scheduler (pg_cron) calling the API. Note: Vercel Hobby is non-commercial only — the frontend will need Vercel Pro before charging hotels.
- WhatsApp: fixed Meta-approved templates with fill-in fields; start with an Indian BSP (**Interakt or AiSensy**), move to Meta Cloud API later. Code talks to a provider adapter so switching is a config change.
- Per-hotel UPI ID stored in the DB (`hotels.upi_vpa`) — public-facing, not a secret. Any payment-gateway API keys stay in env vars.
- No Seedha data to migrate (demo was fictional sample data).
- Stack: TypeScript, Hono (runs on Node locally and Deno on Supabase), Drizzle ORM + SQL migrations, Zod, Vitest. Background jobs: jobs table + pg_cron (pg-boss dropped — needs an always-on server).

## Done
- [x] Schema proposal → `docs/01-schema-proposal.md` (approved)
- [x] API route list → `docs/02-api-routes.md` (approved)
- [x] Repo scaffold: TS + Hono + Drizzle + Zod + Vitest, env config validated at startup
- [x] Full schema in code (`src/db/schema.ts`, 29 tables) + initial migration `drizzle/0000_init.sql`, applied cleanly to Postgres 16
- [x] Idempotent seed: fictional Deodar View hotel, 2 room types, amenity catalogue, default offer, default WhatsApp template
- [x] App skeleton: `/health`, JSON errors, CORS with credentials
- [x] **Step 3 — Auth & roles**: email/password login (argon2id), httpOnly session cookie (30 days, revocable), `/v1/auth/me`, logout, forgot/reset password (resets log out all sessions), login + reset rate limits, owner/staff guard per hotel, platform-admin override, invitations (link returned to owner to share), accept flow for new + existing users, change role / remove member with last-owner protection, audit log + `GET /audit-log`, `npm run admin:create` script
- [x] Code on GitHub (`main`; steps 5–11 developed on `claude/steps-5-11` and merged)
- [x] **Step 4 — Hotel content** (branch `claude/step4-hotel-content`): edit hotel profile / address / contact / UPI ID / times / house rules / policies / "why book direct" perks / publish (owner); hotel + room amenities from a shared catalogue; room types create / edit / reorder / hide / archive with auto slugs and direct-price ≤ base-price check; photo upload via signed Supabase URL → register → reorder → set cover → delete (gallery and per-room); public `GET /v1/public/hotels/:slug` with everything the hotel page needs (only `active` hotels, only `active` rooms, no internal fields); every edit audited and triggers frontend revalidation; only platform admins create/archive hotels
- [x] **Ported for Supabase Edge Functions**: `src/edge.ts` entry + `npm run build:edge` bundle, `supabase/config.toml` (JWT check off — API has its own auth), WASM argon2id (same hash format), Postgres-backed rate limiter (migration `0001`), background-work helper so revalidation survives after the response. Smoke-tested under Deno against Postgres: health, public hotel page, login, /me, rate limit ✓
- [x] **Step 5 — Reviews + QR cards**: QR card batches (CSV export for printing, link to stay, void), card scan page data, review submit (card or booking-ref verification, one review per card/stay, WhatsApp consent recorded), moderation + verification + bulk actions + owner reply, public review list (approved + verified, first names only)
- [x] **Step 6 — Visits / tracked links / booking requests / stays**: `/r/:code` short links, first-landing attribution (QR / WhatsApp / organic / …), "book direct" requests with edit token and price quote, staff confirm → direct stay, stays CRUD + CSV import (upsert by booking ref, per-row errors)
- [x] **Step 7 — Offers + reward codes**: offers CRUD, code issued on verified review (never depends on rating), per-guest limits, public code check, redeem / void / manual issue, daily expiry
- [x] **Step 8 — WhatsApp**: provider adapter (`none` / `console`; real Interakt or AiSensy adapter waits for your pick), per-hotel templates with platform-admin approval, STOP / START handling, consent + opt-out checks before every send, full message log, retry, webhook with secret
- [x] **Step 9 — Dashboard**: home-screen summary (direct vs OTA share, requests, reviews, codes, WhatsApp delivery, traffic, QR scans), funnel by source, time series, roll-up across owned hotels; all in the hotel's time zone
- [x] **Step 10 — Local events**: owner sets event source pages; job fetches each page (internal addresses refused, 3 MB cap), Claude reads it into structured events (only links really on the page are kept, past/unsure events dropped), dedupe across hotels, run history; staff add / edit / delete their own events, feature or hide any; public events list; cron endpoints (`/internal/cron/daily`, `/internal/cron/events`) protected by `CRON_SECRET` (migration `0002`)
- [x] **Step 11 — Frontend guide**: `docs/03-frontend-guide.md` (flows, payloads, revalidation contract)
- [x] **WhatsApp via Meta Cloud API** (hackathon setup, no reseller): Meta adapter (templates + free text, webhook handshake, signature check), free click-to-chat reward flow (guest sends `REWARD <code>`, gets the code as a free reply; works for unverified reviews once staff verify), migration `0003`
- [x] 47 tests passing; edge bundle smoke-tested under Deno

## In progress
- Nothing right now — steps 5–11 are merged into `main`.

## Waiting on you
- [ ] **WhatsApp (Meta test number)**: create the Meta developer app, add your demo phones to the allowed list, and set the WhatsApp secrets in Supabase yourself (steps in README; I won't handle the token). Not tested against real Meta yet; this container can't reach graph.facebook.com.
- [ ] **Claude API key for local events** (optional): create one at console.anthropic.com and set `ANTHROPIC_API_KEY` as a Supabase secret yourself. Costs money per page read — default model is `claude-opus-5-5`; setting `EVENTS_AI_MODEL=claude-haiku-5-5` is far cheaper. Without a key, staff add events by hand.
- [ ] Create the Supabase project when we're ready to deploy (free plan; not blocking local work). Actual Supabase deploy not yet tested.
- [ ] Frontend team: implement the revalidation endpoint and the flows in `docs/03-frontend-guide.md`.
- [ ] Email provider for password-reset/invite emails (e.g. Resend) — until then invite links are shown to the owner to share, and reset links are only logged in dev.
- [ ] Vercel Hobby is non-commercial — frontend needs Vercel Pro before charging hotels.

## Up next
12. Deploy: Supabase (DB, storage, API function, pg_cron schedule from README) + frontend on Vercel
13. After the hackathon, for real hotels: Meta business verification + own number; paid template mode for promotions
14. Email sending for invites / password reset
