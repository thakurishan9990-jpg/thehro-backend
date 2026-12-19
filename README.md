# thehro-backend

Backend API for Thehro (QR review cards → reviews → WhatsApp reward → direct bookings).
The guest-facing frontend lives in a separate project.

## Where it runs
- **Production:** Supabase Edge Functions (Deno) — `src/edge.ts`, bundled by `npm run build:edge`.
  URL: `https://<project-ref>.supabase.co/functions/v1/api/v1/...`
  Deploy: `npm run build:edge && npx supabase functions deploy api --project-ref <ref>`
  Set secrets with `npx supabase secrets set APP_SECRET=... FRONTEND_BASE_URL=... CORS_ORIGINS=...`
  (Supabase provides `SUPABASE_DB_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` automatically.)
- **Scheduled jobs:** Supabase pg_cron calls the API (enable the `pg_cron` and `pg_net` extensions; keep the secret in Vault):
  ```sql
  select vault.create_secret('<same value as CRON_SECRET>', 'cron_secret');
  select cron.schedule('thehro-daily', '17 21 * * *', $$
    select net.http_post(url := 'https://<project-ref>.supabase.co/functions/v1/api/v1/internal/cron/daily',
      headers := jsonb_build_object('x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
      timeout_milliseconds := 60000) $$);
  select cron.schedule('thehro-events', '41 * * * *', $$
    select net.http_post(url := 'https://<project-ref>.supabase.co/functions/v1/api/v1/internal/cron/events',
      headers := jsonb_build_object('x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
      timeout_milliseconds := 150000) $$);
  ```
  (21:17 UTC = 02:47 IST.)
- **WhatsApp (Meta Cloud API, free test setup):**
  1. developers.facebook.com → create an app (type Business) → add the WhatsApp product. Meta gives a free test number.
  2. WhatsApp → API setup: add up to 5 phone numbers that may receive messages (your team's phones for the demo).
  3. Set function secrets yourself:
     - `WHATSAPP_PROVIDER=meta`
     - `WHATSAPP_API_KEY` (access token; the temporary one expires in 24h, a System User token doesn't)
     - `WHATSAPP_PHONE_NUMBER_ID`
     - `WHATSAPP_BUSINESS_NUMBER` (the test number, `+1555…`)
     - `WHATSAPP_WEBHOOK_SECRET` (any long random string)
     - `WHATSAPP_APP_SECRET` (App settings → Basic)
  4. WhatsApp → Configuration → Webhook:
     - Callback URL: `https://<project-ref>.supabase.co/functions/v1/api/webhooks/whatsapp?secret=<WHATSAPP_WEBHOOK_SECRET>`
     - Verify token: the same secret
     - Subscribe to the `messages` field.
  5. Rewards use the free click-to-chat flow by default (`WHATSAPP_REWARD_MODE=click_to_chat`): the guest taps "Get my code on WhatsApp", sends `REWARD <code>`, and gets a free reply. `template` mode pushes the code with an approved template instead (Meta charges per message).
- **Local:** Node (`npm run dev`), or the exact production bundle under Deno: `npm run edge:local` (port 8000, path prefix `/api`).

## Local setup
```bash
cp .env.example .env          # fill in values; never commit .env
npm install
npm run db:migrate            # apply SQL migrations in ./drizzle
npm run db:seed               # fictional demo hotel "deodar-view"
npm run dev                   # http://localhost:8787/health

# first admin login (platform admin, optionally owner of a hotel)
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password' ADMIN_HOTEL_SLUG=deodar-view npm run admin:create
npm test                      # uses a separate database: thehro_test (or TEST_DATABASE_URL)
```

Schema changes: edit `src/db/schema.ts`, then `npm run db:generate -- --name <change>` and commit the new SQL file.

- Design docs: `docs/` (frontend integration guide: `docs/03-frontend-guide.md`)
- Progress: `TASKS.md`
