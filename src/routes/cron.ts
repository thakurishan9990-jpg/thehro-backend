import { timingSafeEqual } from 'node:crypto';
import { and, inArray, lt, or, sql } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app.js';
import { bookingRequests } from '../db/schema.js';
import { closeStaleRuns, hotelsDueForEvents, refreshHotelEvents } from '../domain/events/refresh.js';
import { expireCodes } from '../domain/rewards.js';
import { ApiError } from '../lib/errors.js';
import { pruneRateLimits } from '../lib/rate-limit.js';

/** Called by Supabase pg_cron (via pg_net) with header x-cron-secret. */
const requireCronSecret: MiddlewareHandler<AppEnv> = async (c, next) => {
  const expected = c.get('config').CRON_SECRET;
  const given = c.req.header('x-cron-secret') ?? '';
  if (!expected) throw new ApiError(503, 'not_configured', 'CRON_SECRET is not set');
  if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
    throw new ApiError(401, 'unauthorized', 'Bad cron secret');
  }
  await next();
};

/** Mounted at /v1/internal/cron */
export function cronRoutes() {
  const r = new Hono<AppEnv>();
  r.use('*', requireCronSecret);

  // Housekeeping; schedule once a day.
  r.post('/daily', async (c) => {
    const db = c.get('db');
    const codesExpired = await expireCodes(db);
    // Requests nobody followed up: past their check-in date, or abandoned at the "clicked" step for 14 days.
    const expired = await db
      .update(bookingRequests)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          inArray(bookingRequests.status, ['clicked', 'submitted', 'contacted']),
          or(
            lt(bookingRequests.checkIn, sql`current_date`),
            and(sql`${bookingRequests.status} = 'clicked'`, lt(bookingRequests.createdAt, sql`now() - interval '14 days'`)),
          ),
        ),
      )
      .returning({ id: bookingRequests.id });
    await pruneRateLimits(db);
    const staleRuns = await closeStaleRuns(db);
    return c.json({ codesExpired, bookingRequestsExpired: expired.length, staleRunsClosed: staleRuns });
  });

  // Local events; schedule hourly. Each call reads only a few hotels that are due.
  r.post('/events', async (c) => {
    const cfg = c.get('config');
    if (!c.get('extractor').configured) return c.json({ skipped: 'AI event reading is not set up' });
    const deps = { db: c.get('db'), extractor: c.get('extractor'), fetchPage: c.get('fetchPage') };
    const due = await hotelsDueForEvents(deps.db, cfg.EVENTS_REFRESH_HOURS, cfg.EVENTS_HOTELS_PER_RUN);
    const hotels = [];
    for (const hotelId of due) hotels.push({ hotelId, sources: await refreshHotelEvents(deps, hotelId) });
    return c.json({ hotels });
  });

  return r;
}
