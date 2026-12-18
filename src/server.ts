import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';

const config = loadConfig();
const { db } = createDb(config.DATABASE_URL);
const app = createApp({ db, config });

serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.log(`thehro-backend listening on :${info.port}`);
});
