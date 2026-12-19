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
