// Entry point for Supabase Edge Functions (Deno). Built into supabase/functions/api/index.js by `npm run build:edge`.
// Public URL: https://<project-ref>.supabase.co/functions/v1/api/v1/...
import { Hono } from 'hono';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { createRevalidator } from './lib/revalidate.js';
import { createStorage } from './lib/storage.js';
import { createWhatsAppProvider } from './domain/whatsapp/provider.js';
import { createEventExtractor } from './domain/events/extractor.js';
import { fetchPage } from './domain/events/source.js';

declare const Deno: { env: { toObject(): Record<string, string> }; serve(handler: (req: Request) => Response | Promise<Response>): void };

const env = Deno.env.toObject();
// Supabase injects SUPABASE_DB_URL, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY into every function.
const config = loadConfig({ NODE_ENV: 'production', ...env, DATABASE_URL: env.DATABASE_URL ?? env.SUPABASE_DB_URL });
// One connection per short-lived instance; use the transaction pooler URL in production.
const { db } = createDb(config.DATABASE_URL, { max: 1 });
const app = createApp({ db, config, storage: createStorage(config), revalidator: createRevalidator(config), whatsapp: createWhatsAppProvider(config.WHATSAPP_PROVIDER),
  extractor: createEventExtractor(config),
  fetchPage,
});

// Supabase routes requests to this function under /api.
const root = new Hono().route('/api', app);
Deno.serve(root.fetch);
