import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import type { Config } from './config.js';
import type { Db } from './db/client.js';
import type { Role, SessionUser } from './auth/session.js';
import { ApiError } from './lib/errors.js';
import { loadSession } from './auth/session.js';
import { authRoutes } from './routes/auth.js';
import { teamRoutes } from './routes/admin/team.js';

export type AppEnv = {
  Variables: { db: Db; config: Config; user?: SessionUser; hotelRole?: Role };
};

export function createApp(deps: { db: Db; config: Config }) {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('db', deps.db);
    c.set('config', deps.config);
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
  app.route('/v1/admin/hotels/:hotelId', teamRoutes());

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
