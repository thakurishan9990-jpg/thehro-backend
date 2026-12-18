# Thehro backend — task list

_Last updated: 2026-12-18_

## Decisions (locked)
- DB + photo storage: **Supabase** (used as plain Postgres + S3-style storage, to stay portable)
- Hosting: **Railway** (always-on service for webhooks + background jobs)
- WhatsApp: fixed Meta-approved templates with fill-in fields; start with an Indian BSP (**Interakt or AiSensy**), move to Meta Cloud API later. Code talks to a provider adapter so switching is a config change.
- Per-hotel UPI ID stored in the DB (`hotels.upi_vpa`) — public-facing, not a secret. Any payment-gateway API keys stay in env vars.
- No Seedha data to migrate (demo was fictional sample data).
- Stack: TypeScript, Hono (Node), Drizzle ORM + SQL migrations, Zod, Vitest, pg-boss (queue inside Postgres).

## Done
- [x] Schema proposal → `docs/01-schema-proposal.md` (approved)
- [x] API route list → `docs/02-api-routes.md` (approved)
- [x] Repo scaffold: TS + Hono + Drizzle + Zod + Vitest, env config validated at startup
- [x] Full schema in code (`src/db/schema.ts`, 29 tables) + initial migration `drizzle/0000_init.sql`, applied cleanly to Postgres 16
- [x] Idempotent seed: fictional Deodar View hotel, 2 room types, amenity catalogue, default offer, default WhatsApp template
- [x] App skeleton: `/health`, JSON errors, CORS with credentials; 3 tests passing

## In progress
- [ ] Push to GitHub repo `thehro-backend` (waiting for you to create it via the prompt)

## Blocked — needs you
- [ ] Pick Interakt vs AiSensy, sign up, and add the API key to Railway env vars yourself (I won't handle the key). Not blocking until step 8.
- [ ] Create the Supabase project + Railway service when we're ready to deploy (not blocking local work).

## Up next
3. Auth (email/password, httpOnly sessions) + hotel membership/roles + invitations
4. Hotel / room / media / amenity CRUD + public hotel endpoint + frontend revalidation hook
5. Reviews + moderation + QR cards + verification
6. Visits / tracked links / booking requests / stays (+ CSV import)
7. Offers + reward codes
8. WhatsApp: provider adapter, templates, opt-out, message log, webhooks
9. Dashboard + metrics endpoints
10. Local events job (fetch + AI extraction + dedupe)
11. OpenAPI spec for the frontend team
12. Deploy: Supabase + Railway
