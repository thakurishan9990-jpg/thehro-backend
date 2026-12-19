import type { Config } from '../config.js';
import { background } from './background.js';

export interface Revalidator {
  /** Tell the Next.js site that a hotel's public page changed. Never throws. */
  hotelChanged(slug: string): void;
}

/**
 * Calls the frontend's on-demand revalidation endpoint:
 *   POST FRONTEND_REVALIDATE_URL  { "slugs": ["deodar-view"] }
 *   header x-revalidate-secret: FRONTEND_REVALIDATE_SECRET
 * The frontend team implements that endpoint (revalidatePath(`/h/${slug}`)).
 */
export class HttpRevalidator implements Revalidator {
  constructor(private url: string, private secret: string) {}

  hotelChanged(slug: string) {
    background(fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-revalidate-secret': this.secret },
      body: JSON.stringify({ slugs: [slug] }),
      signal: AbortSignal.timeout(5000),
    })
      .then((res) => {
        if (!res.ok) console.warn(`[revalidate] ${slug}: HTTP ${res.status}`);
      })
      .catch((err) => console.warn(`[revalidate] ${slug}: ${err}`)));
  }
}

export class NoopRevalidator implements Revalidator {
  hotelChanged() {}
}

export function createRevalidator(config: Config): Revalidator {
  return config.FRONTEND_REVALIDATE_URL && config.FRONTEND_REVALIDATE_SECRET
    ? new HttpRevalidator(config.FRONTEND_REVALIDATE_URL, config.FRONTEND_REVALIDATE_SECRET)
    : new NoopRevalidator();
}
