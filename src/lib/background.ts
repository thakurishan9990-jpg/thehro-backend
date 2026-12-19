/**
 * Run work after the response is sent. On Supabase Edge Functions the runtime would otherwise
 * stop the instance once the response is returned, so we hand the promise to EdgeRuntime.waitUntil.
 * On Node the promise simply keeps running. Tests call flushBackground() to wait for it.
 */
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const pending = new Set<Promise<unknown>>();

export function background(p: Promise<unknown>) {
  const safe = p.catch((err) => console.warn(`[background] ${err?.stack ?? err}`)).finally(() => pending.delete(safe));
  pending.add(safe);
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(safe);
}

export async function flushBackground() {
  while (pending.size) await Promise.all([...pending]);
}
