import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { createRevalidator } from './lib/revalidate.js';
import { createStorage } from './lib/storage.js';
import { createWhatsAppProvider } from './domain/whatsapp/provider.js';
import { createEventExtractor } from './domain/events/extractor.js';
import { fetchPage } from './domain/events/source.js';

const config = loadConfig();
const { db } = createDb(config.DATABASE_URL);
const app = createApp({ db, config, storage: createStorage(config), revalidator: createRevalidator(config), whatsapp: createWhatsAppProvider(config.WHATSAPP_PROVIDER),
  extractor: createEventExtractor(config),
  fetchPage,
});

serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.log(`thehro-backend listening on :${info.port}`);
});
