import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ExtractedEvent } from '../src/domain/events/extractor.js';
import { assertPublicUrl, htmlToText } from '../src/domain/events/source.js';
import { flushBackground } from '../src/lib/background.js';
import { parseLocal, todayIn } from '../src/lib/time.js';
import { addMember, client, config, fakeExtractor, fakePages, makeHotel, makeUser, sql } from './helpers.js';

afterAll(() => sql.end());
beforeEach(() => {
  fakeExtractor.next = [];
  fakeExtractor.calls = [];
});

const daysFromNow = (n: number) => {
  const d = new Date(`${todayIn('Asia/Kolkata')}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const ev = (over: Partial<ExtractedEvent>): ExtractedEvent => ({
  title: 'Winter Carnival',
  description: 'Snow games and food stalls',
  category: 'festival',
  starts_at: `${daysFromNow(5)}T17:00`,
  ends_at: null,
  venue_name: 'Mall Road',
  address: null,
  city: 'Shimla',
  url: null,
  price_text: 'Free',
  confidence: 0.9,
  ...over,
});

async function ownerWithHotel() {
  const owner = await makeUser();
  const h = await makeHotel();
  await addMember(h.id, owner.id, 'owner');
  const o = client();
  await o.login(owner.email);
  const base = `/v1/admin/hotels/${h.id}`;
  await o.patch(base, { status: 'active', city: 'Shimla' });
  return { owner, h, o, base };
}

describe('event helpers', () => {
  it('reads local times in the hotel time zone', () => {
    expect(parseLocal('2027-01-14T18:30', 'Asia/Kolkata')!.at.toISOString()).toBe('2027-01-14T13:00:00.000Z');
    expect(parseLocal('2027-02-30', 'Asia/Kolkata')).toBeNull();
    expect(parseLocal('next friday', 'Asia/Kolkata')).toBeNull();
  });

  it('turns HTML into text, keeping JSON-LD and link targets', () => {
    const page = htmlToText(
      `<html><script type="application/ld+json">{"@type":"Event","name":"Fair"}</script><script>evil()</script>
       <p>Ice skating &amp; more <a href="/events/42">details</a></p></html>`,
      'https://tourism.example.org/whats-on',
    );
    expect(page.text).toContain('{"@type":"Event","name":"Fair"}');
    expect(page.text).toContain('Ice skating & more details [https://tourism.example.org/events/42]');
    expect(page.text).not.toContain('evil');
  });

  it('refuses internal addresses', () => {
    for (const u of ['http://localhost/x', 'http://10.0.0.5/', 'http://192.168.1.1', 'http://169.254.169.254/latest', 'ftp://example.org', 'http://[::1]/'])
      expect(() => assertPublicUrl(u), u).toThrow();
    expect(assertPublicUrl('https://hptdc.example.in/events').hostname).toBe('hptdc.example.in');
  });
});

describe('local events', () => {
  it('fetches, filters, dedupes and publishes events from a hotel source', async () => {
    const { h, o, base } = await ownerWithHotel();
    expect((await o.patch(base, { eventSourceUrls: ['http://127.0.0.1/admin'] })).status).toBe(422);
    const src = 'https://tourism.example.org/whats-on';
    expect((await o.patch(base, { eventSourceUrls: [src], eventRadiusKm: 40 })).status).toBe(200);

    fakePages.set(src, '<p>Winter Carnival <a href="https://tourism.example.org/carnival">more</a></p>');
    fakeExtractor.next = [
      ev({ url: 'https://tourism.example.org/carnival' }),
      ev({ title: 'Made-up Gala', url: 'https://invented.example.com/gala' }),
      ev({ title: 'Old Fair', starts_at: daysFromNow(-10) }),
      ev({ title: 'Maybe Something', confidence: 0.2 }),
      ev({ title: 'Bad Date', starts_at: 'sometime in January' }),
    ];
    const res = await o.post(`${base}/events/refresh`);
    expect(res.status).toBe(202);
    await flushBackground();
    expect(fakeExtractor.calls[0]!.pageText).toContain('[https://tourism.example.org/carnival]');
    expect(fakeExtractor.calls[0]!.hotel.city).toBe('Shimla');

    const runs = await o.get(`${base}/events/runs`);
    expect(runs.body.items[0]).toMatchObject({ status: 'ok', eventsFound: 2, eventsNew: 2, source: src });

    const list = await o.get(`${base}/events`);
    expect(list.body.items.map((e: { title: string }) => e.title).sort()).toEqual(['Made-up Gala', 'Winter Carnival']);
    const carnival = list.body.items.find((e: { title: string }) => e.title === 'Winter Carnival');
    const gala = list.body.items.find((e: { title: string }) => e.title === 'Made-up Gala');
    expect(carnival.url).toBe('https://tourism.example.org/carnival');
    expect(gala.url).toBeNull(); // not on the page, so dropped
    expect(carnival.source).toBe('ai:tourism.example.org');

    // Public page
    let pub = await client().get(`/v1/public/hotels/${h.slug}/events?days=30`);
    expect(pub.body.items).toHaveLength(2);
    expect(pub.body.items[0]).not.toHaveProperty('visibility');

    // Hide one, feature the other
    expect((await o.patch(`${base}/events/${gala.id}`, { visibility: 'hidden' })).status).toBe(200);
    expect((await o.patch(`${base}/events/${carnival.id}`, { visibility: 'featured' })).status).toBe(200);
    pub = await client().get(`/v1/public/hotels/${h.slug}/events?days=30`);
    expect(pub.body.items.map((e: { title: string; featured: boolean }) => [e.title, e.featured])).toEqual([['Winter Carnival', true]]);

    // Fetched events can't be edited or deleted, only hidden
    expect((await o.patch(`${base}/events/${carnival.id}`, { title: 'Renamed' })).status).toBe(409);
    expect((await o.del(`${base}/events/${carnival.id}`)).status).toBe(409);

    // Second run finds the same events: nothing new, visibility kept
    fakeExtractor.next = [ev({ url: 'https://tourism.example.org/carnival' })];
    await o.post(`${base}/events/refresh`);
    await flushBackground();
    const runs2 = await o.get(`${base}/events/runs`);
    expect(runs2.body.items[0]).toMatchObject({ status: 'ok', eventsFound: 1, eventsNew: 0 });
    expect((await o.get(`${base}/events`)).body.items).toHaveLength(2);
  });

  it('records a failed source without stopping the others', async () => {
    const { o, base } = await ownerWithHotel();
    const good = 'https://good.example.org/events';
    fakePages.set(good, '<p>Folk night</p>');
    await o.patch(base, { eventSourceUrls: ['https://gone.example.org/events', good] });
    fakeExtractor.next = [ev({ title: 'Folk Night' })];
    await o.post(`${base}/events/refresh`);
    await flushBackground();
    const runs = (await o.get(`${base}/events/runs`)).body.items;
    expect(runs.map((r: { status: string }) => r.status).sort()).toEqual(['failed', 'ok']);
    expect(runs.find((r: { status: string }) => r.status === 'failed').error).toContain('404');
  });

  it('lets staff add, edit and delete their own events; refresh is owner-only', async () => {
    const { h, base } = await ownerWithHotel();
    const staff = await makeUser();
    await addMember(h.id, staff.id, 'staff');
    const s = client();
    await s.login(staff.email);

    const bad = await s.post(`${base}/events`, { title: 'Bonfire', startsAt: 'tomorrow' });
    expect(bad.status).toBe(422);
    const made = await s.post(`${base}/events`, { title: 'Bonfire night', category: 'culture', startsAt: `${daysFromNow(3)}T19:30`, venueName: 'Hotel lawn' });
    expect(made.status).toBe(201);
    expect(new Date(made.body.startsAt).toISOString()).toBe(parseLocal(`${daysFromNow(3)}T19:30`, 'Asia/Kolkata')!.at.toISOString());

    const edited = await s.patch(`${base}/events/${made.body.id}`, { title: 'Bonfire & music', priceText: 'Free for guests' });
    expect(edited.status).toBe(200);
    expect(edited.body.title).toBe('Bonfire & music');
    expect((await client().get(`/v1/public/hotels/${h.slug}/events`)).body.items[0].title).toBe('Bonfire & music');

    expect((await s.post(`${base}/events/refresh`)).status).toBe(403);
    expect((await s.get(`${base}/events/runs`)).status).toBe(403);
    expect((await s.del(`${base}/events/${made.body.id}`)).status).toBe(204);
    expect((await client().get(`/v1/public/hotels/${h.slug}/events`)).body.items).toHaveLength(0);
  });
});

describe('cron endpoints', () => {
  const cron = (path: string, secret?: string) =>
    (async () => {
      const { app } = await import('./helpers.js');
      const res = await app.request(`/v1/internal/cron/${path}`, { method: 'POST', headers: secret ? { 'x-cron-secret': secret } : {} });
      return { status: res.status, body: await res.json() };
    })();

  it('needs the cron secret', async () => {
    expect((await cron('daily')).status).toBe(401);
    expect((await cron('daily', 'wrong-secret-wrong-secret')).status).toBe(401);
  });

  it('runs housekeeping and refreshes hotels that are due', async () => {
    const daily = await cron('daily', config.CRON_SECRET);
    expect(daily.status).toBe(200);
    expect(daily.body).toHaveProperty('codesExpired');

    const { o, base } = await ownerWithHotel();
    const src = 'https://cron.example.org/events';
    fakePages.set(src, '<p>Apple festival</p>');
    await o.patch(base, { eventSourceUrls: [src] });
    fakeExtractor.next = [ev({ title: 'Apple Festival' })];

    const first = await cron('events', config.CRON_SECRET);
    expect(first.status).toBe(200);
    const mine = first.body.hotels.find((x: { sources: { source: string }[] }) => x.sources.some((s) => s.source === src));
    expect(mine.sources[0]).toMatchObject({ status: 'ok', eventsNew: 1 });

    const second = await cron('events', config.CRON_SECRET);
    expect(second.body.hotels.some((x: { sources: { source: string }[] }) => x.sources.some((s) => s.source === src))).toBe(false);
  });
});
