import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../app.js';
import { requireAuth, requireHotelRole } from '../../auth/session.js';
import type { Db } from '../../db/client.js';
import { hotelMembers, hotels } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';

export const OTA_CHANNELS = ['booking_com', 'mmt', 'goibibo', 'agoda', 'airbnb', 'expedia', 'other_ota'];
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Default range = this calendar month in the hotel's timezone. Returns [from, toExclusive). */
function resolveRange(q: { from?: string; to?: string }, timezone: string) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const from = q.from ?? `${today.slice(0, 7)}-01`;
  const to = q.to ?? today;
  if (from > to) throw new ApiError(422, 'validation_failed', '"from" must be on or before "to"');
  if (Date.parse(to) - Date.parse(from) > 400 * 86_400_000) throw new ApiError(422, 'validation_failed', 'Range can be at most ~13 months');
  const toExcl = new Date(Date.parse(to) + 86_400_000).toISOString().slice(0, 10);
  return { from, to, toExcl, timezone };
}

const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);
const n = (v: unknown) => Number(v ?? 0);

async function hotelSummary(db: Db, hotelId: string, r: { from: string; toExcl: string; timezone: string }) {
  // Timestamps are compared in the hotel's local time so "this month" means the hotel's month.
  // col is always a constant column name from this file; timezone and dates are bound parameters.
  const inRange = (col: string) =>
    sql`(${sql.raw(col)} at time zone ${r.timezone}) >= ${r.from}::date and (${sql.raw(col)} at time zone ${r.timezone}) < ${r.toExcl}::date`;
  const [stays, requests, reviews, codes, wa, visits, cards] = await Promise.all([
    db.execute(sql`
      select channel::text as channel, count(*)::int as stays, coalesce(sum(amount_paise),0)::bigint as revenue, coalesce(sum(nights),0)::int as nights
      from stays where hotel_id = ${hotelId} and check_in >= ${r.from} and check_in < ${r.toExcl} group by channel`),
    db.execute(sql`
      select status::text as status, source::text as source, count(*)::int as n
      from booking_requests where hotel_id = ${hotelId} and ${inRange('created_at')} group by status, source`),
    db.execute(sql`
      select
        count(*) filter (where moderation_status = 'pending')::int as pending_all_time,
        count(*) filter (where ${inRange('created_at')})::int as new_in_range,
        count(*) filter (where ${inRange('created_at')} and verification_status = 'verified')::int as verified_in_range,
        round(avg(rating_overall) filter (where ${inRange('created_at')}), 2) as avg_rating_in_range,
        round(avg(rating_overall) filter (where moderation_status = 'approved' and verification_status = 'verified'), 2) as public_avg_rating
      from reviews where hotel_id = ${hotelId}`),
    db.execute(sql`
      select
        count(*) filter (where ${inRange('issued_at')})::int as issued,
        count(*) filter (where ${inRange('redeemed_at')})::int as redeemed,
        count(*) filter (where status = 'issued' and (expires_at is null or expires_at > now()))::int as active_now
      from reward_codes where hotel_id = ${hotelId}`),
    db.execute(sql`
      select status::text as status, count(*)::int as n
      from whatsapp_messages where hotel_id = ${hotelId} and direction = 'outbound' and ${inRange('created_at')} group by status`),
    db.execute(sql`
      select source::text as source, count(*)::int as n from visits where hotel_id = ${hotelId} and ${inRange('created_at')} group by source`),
    db.execute(sql`
      select count(*) filter (where ${inRange('first_scanned_at')})::int as scanned,
             count(*) filter (where status in ('unassigned','issued'))::int as unused
      from qr_cards where hotel_id = ${hotelId}`),
  ]);

  const byChannel = Object.fromEntries(stays.map((s) => [s.channel as string, { stays: n(s.stays), revenuePaise: n(s.revenue), nights: n(s.nights) }]));
  const sum = (keys: string[], f: 'stays' | 'revenuePaise') => keys.reduce((a, k) => a + (byChannel[k]?.[f] ?? 0), 0);
  const direct = byChannel.direct?.stays ?? 0;
  const ota = sum(OTA_CHANNELS, 'stays');
  const allStays = stays.reduce((a, s) => a + n(s.stays), 0);

  const reqByStatus: Record<string, number> = {};
  for (const row of requests) reqByStatus[row.status as string] = (reqByStatus[row.status as string] ?? 0) + n(row.n);
  const reqTotal = Object.values(reqByStatus).reduce((a, b) => a + b, 0);

  const waBy = Object.fromEntries(wa.map((w) => [w.status as string, n(w.n)]));
  const attempted = ['sent', 'delivered', 'read', 'failed'].reduce((a, k) => a + (waBy[k] ?? 0), 0);
  const delivered = (waBy.delivered ?? 0) + (waBy.read ?? 0);

  const rv = reviews[0] ?? {};
  const cd = codes[0] ?? {};
  const visitBy = Object.fromEntries(visits.map((v) => [v.source as string, n(v.n)]));

  return {
    range: { from: r.from, to: new Date(Date.parse(r.toExcl) - 86_400_000).toISOString().slice(0, 10), timezone: r.timezone },
    bookings: {
      total: allStays,
      direct,
      ota,
      other: allStays - direct - ota,
      directShareOfDirectPlusOtaPct: pct(direct, direct + ota),
      directRevenuePaise: byChannel.direct?.revenuePaise ?? 0,
      otaRevenuePaise: sum(OTA_CHANNELS, 'revenuePaise'),
      byChannel,
    },
    bookingRequests: {
      total: reqTotal,
      byStatus: reqByStatus,
      confirmed: reqByStatus.confirmed ?? 0,
      conversionPct: pct(reqByStatus.confirmed ?? 0, reqTotal),
    },
    reviews: {
      pendingModeration: n(rv.pending_all_time),
      newInRange: n(rv.new_in_range),
      verifiedInRange: n(rv.verified_in_range),
      averageRatingInRange: rv.avg_rating_in_range == null ? null : Number(rv.avg_rating_in_range),
      publicAverageRating: rv.public_avg_rating == null ? null : Number(rv.public_avg_rating),
    },
    rewardCodes: {
      issued: n(cd.issued),
      redeemed: n(cd.redeemed),
      redemptionPct: pct(n(cd.redeemed), n(cd.issued)),
      activeNow: n(cd.active_now),
    },
    whatsapp: {
      attempted,
      sent: waBy.sent ?? 0,
      delivered: waBy.delivered ?? 0,
      read: waBy.read ?? 0,
      failed: waBy.failed ?? 0,
      suppressedOptOut: waBy.suppressed_opt_out ?? 0,
      deliveryRatePct: pct(delivered, attempted),
      readRatePct: pct(waBy.read ?? 0, attempted),
    },
    traffic: { visits: Object.values(visitBy).reduce((a, b) => a + b, 0), bySource: visitBy, qrCardsScanned: n(cards[0]?.scanned), qrCardsUnused: n(cards[0]?.unused) },
  };
}

/** Mounted at /admin */
export function dashboardRoutes() {
  const r = new Hono<AppEnv>();
  const RangeQ = z.object({ from: IsoDate.optional(), to: IsoDate.optional() });

  async function tz(db: Db, hotelId: string) {
    const [h] = await db.select({ timezone: hotels.timezone }).from(hotels).where(eq(hotels.id, hotelId));
    return h?.timezone ?? 'Asia/Kolkata';
  }

  r.get('/hotels/:hotelId/dashboard', requireHotelRole('staff'), async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const range = resolveRange(RangeQ.parse(c.req.query()), await tz(db, hotelId));
    return c.json(await hotelSummary(db, hotelId, range));
  });

  // Visits → booking requests → confirmed, per source: which channel actually brings direct bookings?
  r.get('/hotels/:hotelId/metrics/funnel', requireHotelRole('staff'), async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const range = resolveRange(RangeQ.parse(c.req.query()), await tz(db, hotelId));
    const z_ = range.timezone;
    const rows = await db.execute(sql`
      with v as (
        select source::text as source, count(*)::int as visits from visits
        where hotel_id = ${hotelId} and (created_at at time zone ${z_}) >= ${range.from} and (created_at at time zone ${z_}) < ${range.toExcl}
        group by source),
      b as (
        select source::text as source,
               count(*)::int as clicked,
               count(*) filter (where status in ('submitted','contacted','confirmed'))::int as submitted,
               count(*) filter (where status = 'confirmed')::int as confirmed
        from booking_requests
        where hotel_id = ${hotelId} and (created_at at time zone ${z_}) >= ${range.from} and (created_at at time zone ${z_}) < ${range.toExcl}
        group by source)
      select coalesce(v.source, b.source) as source, coalesce(v.visits,0) as visits, coalesce(b.clicked,0) as clicked,
             coalesce(b.submitted,0) as submitted, coalesce(b.confirmed,0) as confirmed
      from v full outer join b on v.source = b.source order by visits desc`);
    return c.json({
      range: { from: range.from, toExclusive: range.toExcl },
      items: rows.map((x) => ({
        source: x.source,
        visits: n(x.visits),
        bookClicks: n(x.clicked),
        requestsSubmitted: n(x.submitted),
        confirmed: n(x.confirmed),
        visitToConfirmedPct: pct(n(x.confirmed), n(x.visits)),
      })),
    });
  });

  // Weekly or daily series for charts.
  r.get('/hotels/:hotelId/metrics/timeseries', requireHotelRole('staff'), async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const q = RangeQ.extend({ interval: z.enum(['day', 'week', 'month']).default('week') }).parse(c.req.query());
    const range = resolveRange(q, await tz(db, hotelId));
    const z_ = range.timezone;
    const step = sql.raw(`'1 ${q.interval}'::interval`);
    const unit = q.interval;
    const rows = await db.execute(sql`
      with buckets as (
        select generate_series(date_trunc(${unit}, ${range.from}::date), ${range.toExcl}::date - 1, ${step})::date as bucket)
      select b.bucket::text as bucket,
        (select count(*) from visits x where x.hotel_id = ${hotelId} and date_trunc(${unit}, x.created_at at time zone ${z_})::date = b.bucket)::int as visits,
        (select count(*) from booking_requests x where x.hotel_id = ${hotelId} and date_trunc(${unit}, x.created_at at time zone ${z_})::date = b.bucket)::int as booking_requests,
        (select count(*) from stays x where x.hotel_id = ${hotelId} and x.channel = 'direct' and date_trunc(${unit}, x.check_in)::date = b.bucket)::int as direct_stays,
        (select count(*) from stays x where x.hotel_id = ${hotelId} and x.channel::text = any(array[${sql.join(OTA_CHANNELS.map((ch) => sql`${ch}`), sql`, `)}]) and date_trunc(${unit}, x.check_in)::date = b.bucket)::int as ota_stays,
        (select count(*) from reviews x where x.hotel_id = ${hotelId} and date_trunc(${unit}, x.created_at at time zone ${z_})::date = b.bucket)::int as reviews,
        (select count(*) from reward_codes x where x.hotel_id = ${hotelId} and date_trunc(${unit}, x.redeemed_at at time zone ${z_})::date = b.bucket)::int as codes_redeemed
      from buckets b order by b.bucket`);
    return c.json({
      interval: q.interval,
      items: rows.map((x) => ({
        bucket: x.bucket,
        visits: n(x.visits),
        bookingRequests: n(x.booking_requests),
        directStays: n(x.direct_stays),
        otaStays: n(x.ota_stays),
        reviews: n(x.reviews),
        codesRedeemed: n(x.codes_redeemed),
      })),
    });
  });

  // Owners with several properties: one row per hotel.
  r.get('/dashboard', requireAuth, async (c) => {
    const user = c.get('user')!;
    const db = c.get('db');
    const q = RangeQ.parse(c.req.query());
    const list = user.isPlatformAdmin
      ? await db.select({ id: hotels.id, name: hotels.name, slug: hotels.slug, timezone: hotels.timezone }).from(hotels).where(inArray(hotels.status, ['active', 'draft']))
      : await db
          .select({ id: hotels.id, name: hotels.name, slug: hotels.slug, timezone: hotels.timezone })
          .from(hotelMembers)
          .innerJoin(hotels, eq(hotels.id, hotelMembers.hotelId))
          .where(and(eq(hotelMembers.userId, user.id), eq(hotelMembers.role, 'owner')));
    const items = [];
    for (const h of list.slice(0, 100)) {
      const s = await hotelSummary(db, h.id, resolveRange(q, h.timezone));
      items.push({
        hotel: { id: h.id, name: h.name, slug: h.slug },
        directBookings: s.bookings.direct,
        otaBookings: s.bookings.ota,
        directSharePct: s.bookings.directShareOfDirectPlusOtaPct,
        pendingReviews: s.reviews.pendingModeration,
        codesIssued: s.rewardCodes.issued,
        codesRedeemed: s.rewardCodes.redeemed,
        whatsappDeliveryRatePct: s.whatsapp.deliveryRatePct,
      });
    }
    const t = items.reduce((a, i) => ({ direct: a.direct + i.directBookings, ota: a.ota + i.otaBookings }), { direct: 0, ota: 0 });
    return c.json({ totals: { directBookings: t.direct, otaBookings: t.ota, directSharePct: pct(t.direct, t.direct + t.ota) }, items });
  });

  return r;
}
