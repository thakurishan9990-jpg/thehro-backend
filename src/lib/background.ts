/**
 * Run work after the response is sent. On Supabase Edge Functions the runtime would otherwise
 * stop the instance once the response is returned, so we hand the promise to EdgeRuntime.waitUntil.
 * On Node the promise simply keeps running.
 */
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

export function background(p: Promise<unknown>) {
  const safe = p.catch((err) => console.warn(`[background] ${err}`));
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(safe);
}
