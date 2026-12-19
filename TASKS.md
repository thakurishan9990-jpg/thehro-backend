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
- [x] Code on GitHub (`main`)
- [x] **Step 4 — Hotel content** (branch `claude/step4-hotel-content`): edit hotel profile / address / contact / UPI ID / times / house rules / policies / "why book direct" perks / publish (owner); hotel + room amenities from a shared catalogue; room types create / edit / reorder / hide / archive with auto slugs and direct-price ≤ base-price check; photo upload via signed Supabase URL → register → reorder → set cover → delete (gallery and per-room); public `GET /v1/public/hotels/:slug` with everything the hotel page needs (only `active` hotels, only `active` rooms, no internal fields); every edit audited and triggers frontend revalidation; only platform admins create/archive hotels
- [x] 23 tests passing (separate `thehro_test` database)
- [x] **Ported for Supabase Edge Functions**: `src/edge.ts` entry + `npm run build:edge` bundle, `supabase/config.toml` (JWT check off — API has its own auth), WASM argon2id (same hash format), Postgres-backed rate limiter (migration `0001`), background-work helper so revalidation survives after the response. Smoke-tested under Deno against Postgres: health, public hotel page, login, /me, rate limit ✓

## In progress
- [ ] Step 5 — Reviews + moderation + QR cards + verification

## Waiting on you
- [ ] Pick Interakt vs AiSensy, sign up, and add the API key to Supabase function secrets yourself (I won't handle the key). Not blocking until step 8.
- [ ] Create the Supabase project when we're ready to deploy (free plan; not blocking local work). Actual Supabase deploy not yet tested.
- [ ] Frontend team: implement the revalidation endpoint described in `docs/02-api-routes.md` (not blocking backend work).
- [ ] Email provider for password-reset/invite emails (e.g. Resend) — until then invite links are shown to the owner to share, and reset links are only logged in dev.

## Up next
6. Visits / tracked links / booking requests / stays (+ CSV import)
7. Offers + reward codes
8. WhatsApp: provider adapter, templates, opt-out, message log, webhooks
9. Dashboard + metrics endpoints
10. Local events job (fetch + AI extraction + dedupe)
11. OpenAPI spec for the frontend team
12. Deploy: Supabase (DB, storage, API function, pg_cron) + frontend on Vercel
