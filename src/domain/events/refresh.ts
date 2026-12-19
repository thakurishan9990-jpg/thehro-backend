import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { eventFetchRuns, events, hotelEvents, hotels } from '../../db/schema.js';
import { haversineKm, parseLocal, todayIn } from '../../lib/time.js';
import type { EventExtractor, ExtractedEvent } from './extractor.js';
import type { PageFetcher } from './source.js';

export type EventsDeps = { db: Db; extractor: EventExtractor; fetchPage: PageFetcher };

const MIN_CONFIDENCE = 0.5;
const MAX_DAYS_AHEAD = 365;

export function dedupeHash(title: string, localDate: string, venue: string | null) {
  const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return createHash('sha256')
    .update(`${norm(title)}|${localDate}|${norm(venue ?? '')}`)
    .digest('hex');
}

type Hotel = typeof hotels.$inferSelect;

function clean(s: string | null | undefined, max: number) {
  const t = s?.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

/** Turns one model-extracted event into a row, or null if it fails our own checks. */
export function toEventRow(e: ExtractedEvent, hotel: Hotel, page: { url: string; text: string }, source: string) {
  const title = clean(e.title, 200);
  if (!title || title.length < 3) return null;
  if (!(e.confidence >= MIN_CONFIDENCE)) return null;
  const start = parseLocal(e.starts_at, hotel.timezone);
  if (!start) return null;
  const end = e.ends_at ? parseLocal(e.ends_at, hotel.timezone) : null;
  const today = parseLocal(todayIn(hotel.timezone), hotel.timezone)!.at;
  // A date-only event counts as running all day; keep events still happening today.
  const effectiveEnd = end?.at ?? new Date(start.at.getTime() + (start.dateOnly ? 86_400_000 : 0));
  if (effectiveEnd < today && start.at < today) return null;
  if (start.at.getTime() > today.getTime() + MAX_DAYS_AHEAD * 86_400_000) return null;
  // Only keep a link the page really contains, so a made-up URL never reaches guests.
  const url = e.url && /^https?:\/\//i.test(e.url) && page.text.includes(e.url) ? e.url.slice(0, 1000) : null;
  const venueName = clean(e.venue_name, 200);
  return {
    title,
    description: clean(e.description, 600),
    category: e.category,
    startsAt: start.at,
    endsAt: end && end.at >= start.at ? end.at : null,
    venueName,
    address: clean(e.address, 300),
    city: clean(e.city, 120),
    url,
    priceText: clean(e.price_text, 80),
    source,
    extractionConfidence: Math.min(1, Math.max(0, e.confidence)).toFixed(2),
    dedupeHash: dedupeHash(title, e.starts_at.slice(0, 10), venueName),
  };
}

export function distanceFromHotel(hotel: Hotel, ev: { latitude: string | null; longitude: string | null }) {
  if (hotel.latitude === null || hotel.longitude === null || ev.latitude === null || ev.longitude === null) return null;
  return haversineKm({ lat: +hotel.latitude, lng: +hotel.longitude }, { lat: +ev.latitude, lng: +ev.longitude });
}

/** Saves events (deduplicated across all hotels) and links them to the hotel. Returns how many were new. */
async function storeEvents(db: Db, hotel: Hotel, rows: NonNullable<ReturnType<typeof toEventRow>>[]) {
  let created = 0;
  for (const row of rows) {
    const inserted = await db.insert(events).values(row).onConflictDoNothing({ target: events.dedupeHash }).returning();
    const ev = inserted[0] ?? (await db.select().from(events).where(eq(events.dedupeHash, row.dedupeHash)))[0];
    if (!ev) continue;
    if (inserted.length) created++;
    const km = distanceFromHotel(hotel, ev);
    if (km !== null && km > hotel.eventRadiusKm) continue;
    await db
      .insert(hotelEvents)
      .values({ hotelId: hotel.id, eventId: ev.id, distanceKm: km === null ? null : km.toFixed(2) })
      .onConflictDoNothing();
  }
  return created;
}

/** Reads every event source of one hotel. Each source gets its own run row, so one bad page doesn't hide the rest. */
export async function refreshHotelEvents(deps: EventsDeps, hotelId: string) {
  const [hotel] = await deps.db.select().from(hotels).where(eq(hotels.id, hotelId));
  if (!hotel) return [];
  const results: { source: string; status: 'ok' | 'failed'; eventsFound: number; eventsNew: number; error?: string }[] = [];
  for (const sourceUrl of hotel.eventSourceUrls) {
    const [run] = await deps.db.insert(eventFetchRuns).values({ hotelId, source: sourceUrl }).returning({ id: eventFetchRuns.id });
    try {
      const page = await deps.fetchPage(sourceUrl);
      const { events: found } = await deps.extractor.extract({
        pageUrl: page.url,
        pageText: page.text,
        today: todayIn(hotel.timezone),
        hotel: { name: hotel.name, city: hotel.city, state: hotel.state, countryCode: hotel.countryCode },
      });
      const rows = found.map((e) => toEventRow(e, hotel, page, `ai:${new URL(sourceUrl).hostname}`)).filter((r) => r !== null);
      const eventsNew = await storeEvents(deps.db, hotel, rows);
      const note = page.truncated ? 'Page was longer than the reading limit; only its first part was read.' : null;
      await deps.db
        .update(eventFetchRuns)
        .set({ status: 'ok', finishedAt: new Date(), eventsFound: rows.length, eventsNew, error: note })
        .where(eq(eventFetchRuns.id, run!.id));
      results.push({ source: sourceUrl, status: 'ok', eventsFound: rows.length, eventsNew });
    } catch (err) {
      const error = String((err as Error)?.message ?? err).slice(0, 500);
      await deps.db
        .update(eventFetchRuns)
        .set({ status: 'failed', finishedAt: new Date(), error })
        .where(eq(eventFetchRuns.id, run!.id));
      results.push({ source: sourceUrl, status: 'failed', eventsFound: 0, eventsNew: 0, error });
    }
  }
  return results;
}

/** Active hotels with event sources whose last run is older than `refreshHours`, least recently read first. */
export async function hotelsDueForEvents(db: Db, refreshHours: number, limit: number) {
  const rows = await db.execute<{ id: string }>(sql`
    select h.id from hotels h
    left join lateral (select max(started_at) as last from event_fetch_runs r where r.hotel_id = h.id) r on true
    where h.status = 'active' and cardinality(h.event_source_urls) > 0
      and (r.last is null or r.last < now() - make_interval(hours => ${refreshHours}))
    order by r.last asc nulls first
    limit ${limit}`);
  return rows.map((r) => r.id);
}

/** Runs left "running" by a crashed instance are closed so the history stays honest. */
export async function closeStaleRuns(db: Db) {
  const rows = await db
    .update(eventFetchRuns)
    .set({ status: 'failed', finishedAt: new Date(), error: 'Run did not finish (instance stopped)' })
    .where(and(eq(eventFetchRuns.status, 'running'), sql`${eventFetchRuns.startedAt} < now() - interval '1 hour'`))
    .returning({ id: eventFetchRuns.id });
  return rows.length;
}
