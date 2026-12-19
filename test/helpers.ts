import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { ConsoleProvider } from '../src/domain/whatsapp/provider.js';
import type { EventExtractor, ExtractedEvent, ExtractInput } from '../src/domain/events/extractor.js';
import { htmlToText, SourceError, type PageFetcher } from '../src/domain/events/source.js';
import { hashPassword } from '../src/auth/password.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db/client.js';
import { hotelMembers, hotels, users } from '../src/db/schema.js';

export const config = loadConfig();
export const { db, sql } = createDb(config.DATABASE_URL);
/** In-memory fakes so tests never call Supabase or the frontend. */
export const fakeStorage = {
  removed: [] as string[],
  async createUploadUrl(key: string) {
    return { uploadUrl: `https://storage.test/upload/${key}?token=t`, method: 'PUT' as const };
  },
  publicUrl: (key: string) => `https://storage.test/public/${key}`,
  async remove(keys: string[]) {
    this.removed.push(...keys);
  },
};
export const revalidated: string[] = [];
export const whatsapp = new ConsoleProvider(false);
/** Fake AI extractor: returns whatever a test puts in `next`, records what it was asked. */
class FakeExtractor implements EventExtractor {
  configured = true;
  next: ExtractedEvent[] = [];
  calls: ExtractInput[] = [];
  async extract(input: ExtractInput) {
    this.calls.push(input);
    return { events: this.next, model: 'fake' };
  }
}
export const fakeExtractor = new FakeExtractor();
/** Fake web: pages keyed by URL. */
export const fakePages = new Map<string, string>();
export const fakeFetchPage: PageFetcher = async (url) => {
  const html = fakePages.get(url);
  if (html === undefined) throw new SourceError('Source answered HTTP 404');
  return htmlToText(html, url);
};
export const deps = {
  db,
  config,
  storage: fakeStorage,
  revalidator: { hotelChanged: (slug: string) => void revalidated.push(slug) },
  whatsapp,
  extractor: fakeExtractor,
  fetchPage: fakeFetchPage,
};
export const app = createApp(deps);

export const PASSWORD = 'correct-horse-battery';

export async function makeUser(opts: { admin?: boolean } = {}) {
  const email = `u-${randomUUID().slice(0, 8)}@example.com`;
  const [u] = await db
    .insert(users)
    .values({ email, passwordHash: await hashPassword(PASSWORD), fullName: 'Test User', isPlatformAdmin: opts.admin ?? false })
    .returning();
  return u!;
}

export async function makeHotel() {
  const [h] = await db.insert(hotels).values({ slug: `h-${randomUUID().slice(0, 8)}`, name: 'Test Hotel' }).returning();
  return h!;
}

export async function addMember(hotelId: string, userId: string, role: 'owner' | 'staff') {
  await db.insert(hotelMembers).values({ hotelId, userId, role });
}

/** Tiny client that keeps the session cookie between calls. */
export function client(target: { request: typeof app.request } = app) {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await target.request(path, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!.endsWith('=') ? '' : set.split(';')[0]!;
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b?: unknown) => call('POST', p, b ?? {}),
    patch: (p: string, b?: unknown) => call('PATCH', p, b ?? {}),
    del: (p: string) => call('DELETE', p),
    put: (p: string, b?: unknown) => call('PUT', p, b ?? {}),
    login: (email: string, password = PASSWORD) => call('POST', '/v1/auth/login', { email, password }),
    cookie: () => cookie,
  };
}
