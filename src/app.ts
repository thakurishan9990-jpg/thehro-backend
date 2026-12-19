import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import type { Config } from './config.js';
import type { Db } from './db/client.js';
import type { Role, SessionUser } from './auth/session.js';
import { ApiError } from './lib/errors.js';
import type { Storage } from './lib/storage.js';
import type { Revalidator } from './lib/revalidate.js';
import type { WhatsAppProvider } from './domain/whatsapp/provider.js';
import { loadSession } from './auth/session.js';
import { authRoutes } from './routes/auth.js';
import { teamRoutes } from './routes/admin/team.js';
import { hotelAdminRoutes } from './routes/admin/hotels.js';
import { roomRoutes } from './routes/admin/rooms.js';
import { mediaRoutes } from './routes/admin/media.js';
import { publicHotelRoutes } from './routes/public/hotels.js';
import { adminReviewRoutes, publicReviewRoutes } from './routes/reviews.js';
import { qrCardRoutes } from './routes/admin/qr-cards.js';
import { adminBookingRoutes, publicBookingRoutes, redirectRoutes } from './routes/bookings.js';
import { offerRoutes } from './routes/admin/offers.js';
import { adminOptOutRoutes, adminWhatsappRoutes, webhookRoutes } from './routes/whatsapp.js';
import { dashboardRoutes } from './routes/admin/dashboard.js';
import { adminEventRoutes, publicEventRoutes } from './routes/events.js';
import { cronRoutes } from './routes/cron.js';
import type { EventExtractor } from './domain/events/extractor.js';
import type { PageFetcher } from './domain/events/source.js';

export type AppDeps = {
  db: Db;
  config: Config;
  storage: Storage;
  revalidator: Revalidator;
  whatsapp: WhatsAppProvider;
  extractor: EventExtractor;
  fetchPage: PageFetcher;
};
export type AppEnv = {
  Variables: AppDeps & { user?: SessionUser; hotelRole?: Role };
};

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('db', deps.db);
    c.set('config', deps.config);
    c.set('storage', deps.storage);
    c.set('revalidator', deps.revalidator);
    c.set('whatsapp', deps.whatsapp);
    c.set('extractor', deps.extractor);
    c.set('fetchPage', deps.fetchPage);
    await next();
  });

  app.use(
    '*',
    cors({
      origin: deps.config.CORS_ORIGINS.split(',').map((s) => s.trim()),
      credentials: true,
    }),
  );

  app.get('/health', async (c) => {
    await deps.db.execute(sql`select 1`);
    return c.json({ ok: true });
  });

  app.use('/v1/*', loadSession);
  app.route('/v1/auth', authRoutes());
  app.route('/v1/public', publicHotelRoutes());
  app.route('/v1/public', publicReviewRoutes());
  app.route('/v1/public', publicBookingRoutes());
  app.route('/v1/public', publicEventRoutes());
  app.route('/v1/internal/cron', cronRoutes());
  app.route('/', redirectRoutes());
  app.route('/webhooks', webhookRoutes());
  app.route('/v1/admin', adminOptOutRoutes());
  app.route('/v1/admin', hotelAdminRoutes());
  app.route('/v1/admin', dashboardRoutes());
  app.route('/v1/admin/hotels/:hotelId', teamRoutes());
  app.route('/v1/admin/hotels/:hotelId', roomRoutes());
  app.route('/v1/admin/hotels/:hotelId', mediaRoutes());
  app.route('/v1/admin/hotels/:hotelId', adminReviewRoutes());
  app.route('/v1/admin/hotels/:hotelId', qrCardRoutes());
  app.route('/v1/admin/hotels/:hotelId', adminBookingRoutes());
  app.route('/v1/admin/hotels/:hotelId', offerRoutes());
  app.route('/v1/admin/hotels/:hotelId', adminWhatsappRoutes());
  app.route('/v1/admin/hotels/:hotelId', adminEventRoutes());

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404));

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status);
    }
    if (err instanceof ZodError) {
      return c.json(
        { error: { code: 'validation_failed', message: 'Invalid input', fields: err.flatten().fieldErrors } },
        422,
      );
    }
    if (err instanceof HTTPException) {
      return c.json({ error: { code: 'http_error', message: err.message } }, err.status);
    }
    console.error(err);
    return c.json({ error: { code: 'internal', message: 'Something went wrong' } }, 500);
  });

  return app;
}
