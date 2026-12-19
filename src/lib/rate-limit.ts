import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { hashToken } from './crypto.js';

/**
 * Postgres-backed fixed-window limiter. Works across any number of instances
 * (Supabase Edge Functions start many short-lived ones). One atomic upsert per check.
 */
export class RateLimiter {
  constructor(private opts: { name: string; max: number; windowMs: number }) {}

  /** Records a hit; returns false when the key is over its limit. */
  async hit(db: Db, secret: string, rawKey: string): Promise<boolean> {
    const key = `${this.opts.name}:${hashToken(rawKey, secret)}`;
    const seconds = Math.ceil(this.opts.windowMs / 1000);
    const rows = await db.execute<{ count: number }>(sql`
      insert into rate_limits (key, window_start, count) values (${key}, now(), 1)
      on conflict (key) do update set
        count = case when rate_limits.window_start < now() - make_interval(secs => ${seconds})
                     then 1 else rate_limits.count + 1 end,
        window_start = case when rate_limits.window_start < now() - make_interval(secs => ${seconds})
                     then now() else rate_limits.window_start end
      returning count`);
    return Number(rows[0]?.count ?? 1) <= this.opts.max;
  }
}

/** Housekeeping (called from the daily cron): drop counters older than a day. */
export async function pruneRateLimits(db: Db) {
  await db.execute(sql`delete from rate_limits where window_start < now() - interval '1 day'`);
}
