import { and, desc, eq, gte, lt, ne, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import type { Db } from '../db/client.js';
import { requireHotelRole } from '../auth/session.js';
import { eventFetchRuns, events, hotelEvents, hotels } from '../db/schema.js';
import { EVENT_CATEGORIES } from '../domain/events/extractor.js';
import { distanceFromHotel, refreshHotelEvents } from '../domain/events/refresh.js';
import { audit } from '../lib/audit.js';
import { background } from '../lib/background.js';
import { ApiError, notFound } from '../lib/errors.js';
import { parseEventTime } from '../lib/time.js';
import { optText, Uuid } from '../lib/validation.js';

const EventTime = z.string().trim().max(40);

const EventBase = z.object({
  title: z.string().trim().min(3).max(200),
  description: optText(600),
  category: z.enum(EVENT_CATEGORIES),
  // "2027-01-14T18:30" (hotel's local time), "2027-01-14" (all day) or ISO with offset
  startsAt: EventTime,
  endsAt: EventTime.nullable().optional(),
  venueName: optText(200),
  address: optText(300),
  city: optText(120),
  url: z.string().url().max(1000).nullable().optional(),
  imageUrl: z.string().url().max(1000).nullable().optional(),
  priceText: optText(80),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
});
const ManualEvent = EventBase.extend({ category: z.enum(EVENT_CATEGORIES).default('other') });
const PatchEvent = EventBase.partial().extend({ visibility: z.enum(['auto', 'featured', 'hidden']).optional() });

const ListQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  includeHidden: z.enum(['true', 'false']).default('true'),
});

const eventCols = {
  id: events.id,
  title: events.title,
  description: events.description,
  category: events.category,
  startsAt: events.startsAt,
  endsAt: events.endsAt,
  venueName: events.venueName,
  address: events.address,
  city: events.city,
  url: events.url,
  imageUrl: events.imageUrl,
  priceText: events.priceText,
  distanceKm: hotelEvents.distanceKm,
  visibility: hotelEvents.visibility,
};

const toNum = (v: string | null) => (v === null ? null : Number(v));

/** Events still happening (not yet ended) that start within `days`. */
function upcoming(days: number) {
  return and(
    gte(sql`coalesce(${events.endsAt}, ${events.startsAt} + interval '1 day')`, sql`now()`),
    lt(events.startsAt, sql`now() + make_interval(days => ${days})`),
  );
}

async function loadHotel(db: Db, hotelId: string) {
  const [h] = await db.select().from(hotels).where(eq(hotels.id, hotelId));
  if (!h) throw notFound('Hotel');
  return h;
}

function times(b: { startsAt?: string; endsAt?: string | null }, tz: string) {
  const out: { startsAt?: Date; endsAt?: Date | null } = {};
  if (b.startsAt !== undefined) {
    const s = parseEventTime(b.startsAt, tz);
    if (!s) throw new ApiError(422, 'validation_failed', 'startsAt must be YYYY-MM-DD, YYYY-MM-DDTHH:MM or an ISO time');
    out.startsAt = s;
  }
  if (b.endsAt !== undefined) {
    if (b.endsAt === null) out.endsAt = null;
    else {
      const e = parseEventTime(b.endsAt, tz);
      if (!e) throw new ApiError(422, 'validation_failed', 'endsAt must be YYYY-MM-DD, YYYY-MM-DDTHH:MM or an ISO time');
      out.endsAt = e;
    }
  }
  return out;
}

const coord = (v: number | null | undefined) => (v === undefined ? undefined : v === null ? null : v.toFixed(6));

/** Mounted at /admin/hotels/:hotelId */
export function adminEventRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  r.get('/events', staff, async (c) => {
    const q = ListQuery.parse(c.req.query());
    const rows = await c
      .get('db')
      .select({ ...eventCols, source: events.source, confidence: events.extractionConfidence, manual: sql<boolean>`${events.createdByHotelId} is not null` })
      .from(hotelEvents)
      .innerJoin(events, eq(events.id, hotelEvents.eventId))
      .where(and(eq(hotelEvents.hotelId, c.req.param('hotelId')!), upcoming(q.days), q.includeHidden === 'false' ? ne(hotelEvents.visibility, 'hidden') : undefined))
      .orderBy(events.startsAt);
    return c.json({ items: rows.map((e) => ({ ...e, distanceKm: toNum(e.distanceKm), confidence: toNum(e.confidence) })) });
  });

  r.post('/events', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const hotel = await loadHotel(c.get('db'), hotelId);
    const b = ManualEvent.parse(await c.req.json());
    const t = times(b, hotel.timezone);
    const { startsAt: _s, endsAt: _e, latitude: _la, longitude: _lo, ...fields } = b;
    if (t.endsAt && t.endsAt < t.startsAt!) throw new ApiError(422, 'validation_failed', 'endsAt is before startsAt');
    const db = c.get('db');
    const ev = await db.transaction(async (tx) => {
      const [ev] = await tx
        .insert(events)
        .values({
          ...fields,
          startsAt: t.startsAt!,
          endsAt: t.endsAt ?? null,
          latitude: coord(b.latitude),
          longitude: coord(b.longitude),
          source: 'manual',
          createdByHotelId: hotelId,
          dedupeHash: `manual:${crypto.randomUUID()}`,
        })
        .returning();
      const km = distanceFromHotel(hotel, ev!);
      await tx.insert(hotelEvents).values({ hotelId, eventId: ev!.id, distanceKm: km === null ? null : km.toFixed(2) });
      return ev!;
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'event.create', entityType: 'event', entityId: ev.id, diff: b });
    c.get('revalidator').hotelChanged(hotel.slug);
    return c.json(ev, 201);
  });

  r.patch('/events/:eventId', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const eventId = Uuid.parse(c.req.param('eventId'));
    const hotel = await loadHotel(c.get('db'), hotelId);
    const db = c.get('db');
    const [link] = await db
      .select({ manualFor: events.createdByHotelId })
      .from(hotelEvents)
      .innerJoin(events, eq(events.id, hotelEvents.eventId))
      .where(and(eq(hotelEvents.hotelId, hotelId), eq(hotelEvents.eventId, eventId)));
    if (!link) throw notFound('Event');
    const { visibility, ...given } = PatchEvent.parse(await c.req.json());
    const fields = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)) as typeof given;
    if (Object.keys(fields).length) {
      if (link.manualFor !== hotelId) throw new ApiError(409, 'not_editable', 'Only events your team added can be edited; fetched events can be featured or hidden');
      const t = times(fields, hotel.timezone);
      const { latitude, longitude, startsAt: _s, endsAt: _e, ...rest } = fields;
      await db
        .update(events)
        .set({ ...rest, ...t, latitude: coord(latitude), longitude: coord(longitude), updatedAt: new Date() })
        .where(eq(events.id, eventId));
    }
    if (visibility) await db.update(hotelEvents).set({ visibility }).where(and(eq(hotelEvents.hotelId, hotelId), eq(hotelEvents.eventId, eventId)));
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'event.update', entityType: 'event', entityId: eventId, diff: { visibility, ...fields } });
    c.get('revalidator').hotelChanged(hotel.slug);
    const [row] = await db
      .select(eventCols)
      .from(hotelEvents)
      .innerJoin(events, eq(events.id, hotelEvents.eventId))
      .where(and(eq(hotelEvents.hotelId, hotelId), eq(hotelEvents.eventId, eventId)));
    return c.json({ ...row!, distanceKm: toNum(row!.distanceKm) });
  });

  r.delete('/events/:eventId', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const eventId = Uuid.parse(c.req.param('eventId'));
    const hotel = await loadHotel(c.get('db'), hotelId);
    const db = c.get('db');
    const [ev] = await db.select({ manualFor: events.createdByHotelId }).from(events).where(eq(events.id, eventId));
    if (!ev) throw notFound('Event');
    if (ev.manualFor !== hotelId) throw new ApiError(409, 'not_deletable', 'Fetched events cannot be deleted; hide them instead');
    await db.delete(events).where(eq(events.id, eventId));
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'event.delete', entityType: 'event', entityId: eventId });
    c.get('revalidator').hotelChanged(hotel.slug);
    return c.body(null, 204);
  });

  r.post('/events/refresh', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const hotel = await loadHotel(c.get('db'), hotelId);
    if (!hotel.eventSourceUrls.length) throw new ApiError(422, 'no_sources', 'Add event source URLs to the hotel first');
    if (!c.get('extractor').configured) throw new ApiError(503, 'not_configured', 'AI event reading is not set up on this server');
    const deps = { db: c.get('db'), extractor: c.get('extractor'), fetchPage: c.get('fetchPage') };
    background(refreshHotelEvents(deps, hotelId).then(() => c.get('revalidator').hotelChanged(hotel.slug)));
    return c.json({ queued: true, sources: hotel.eventSourceUrls.length }, 202);
  });

  r.get('/events/runs', owner, async (c) => {
    const rows = await c
      .get('db')
      .select()
      .from(eventFetchRuns)
      .where(eq(eventFetchRuns.hotelId, c.req.param('hotelId')!))
      .orderBy(desc(eventFetchRuns.startedAt))
      .limit(50);
    return c.json({ items: rows });
  });

  return r;
}

/** Mounted at /public */
export function publicEventRoutes() {
  const r = new Hono<AppEnv>();
  r.get('/hotels/:slug/events', async (c) => {
    const days = z.coerce.number().int().min(1).max(60).default(14).parse(c.req.query('days'));
    const db = c.get('db');
    const [hotel] = await db
      .select({ id: hotels.id })
      .from(hotels)
      .where(and(eq(hotels.slug, c.req.param('slug')), eq(hotels.status, 'active')));
    if (!hotel) throw notFound('Hotel');
    const rows = await db
      .select(eventCols)
      .from(hotelEvents)
      .innerJoin(events, eq(events.id, hotelEvents.eventId))
      .where(and(eq(hotelEvents.hotelId, hotel.id), or(eq(hotelEvents.visibility, 'auto'), eq(hotelEvents.visibility, 'featured')), upcoming(days)))
      .orderBy(events.startsAt)
      .limit(50);
    c.header('cache-control', 'public, max-age=600');
    return c.json({
      items: rows.map(({ visibility, distanceKm, ...e }) => ({ ...e, distanceKm: toNum(distanceKm), featured: visibility === 'featured' })),
    });
  });
  return r;
}
