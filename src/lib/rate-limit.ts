/**
 * Small in-memory fixed-window limiter. Good enough for a single Railway instance;
 * swap for a Postgres-backed limiter if we ever run more than one replica.
 */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(private opts: { max: number; windowMs: number }) {}

  /** Records a hit; returns false when the key is over its limit. */
  hit(key: string, now = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.opts.windowMs });
      if (this.hits.size > 50_000) this.sweep(now);
      return true;
    }
    entry.count += 1;
    return entry.count <= this.opts.max;
  }

  private sweep(now: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}
