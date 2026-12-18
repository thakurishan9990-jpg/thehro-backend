# thehro-backend

Backend API for Thehro (QR review cards → reviews → WhatsApp reward → direct bookings).
The guest-facing frontend lives in a separate project.

## Local setup
```bash
cp .env.example .env          # fill in values; never commit .env
npm install
npm run db:migrate            # apply SQL migrations in ./drizzle
npm run db:seed               # fictional demo hotel "deodar-view"
npm run dev                   # http://localhost:8787/health
npm test
```

Schema changes: edit `src/db/schema.ts`, then `npm run db:generate -- --name <change>` and commit the new SQL file.

- Design docs: `docs/`
- Progress: `TASKS.md`
