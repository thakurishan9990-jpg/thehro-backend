import { afterAll, describe, expect, it } from 'vitest';
import { offers, rewardCodes, whatsappMessages } from '../src/db/schema.js';
import { upsertGuest } from '../src/domain/guests.js';
import { addMember, client, db, makeHotel, makeUser, sql } from './helpers.js';

afterAll(() => sql.end());

describe('dashboard', () => {
  it('summarises bookings, reviews, codes, WhatsApp and traffic for a date range', async () => {
    const owner = await makeUser();
    const outsider = await makeUser();
    const h = await makeHotel();
    await addMember(h.id, owner.id, 'owner');
    const o = client();
    await o.login(owner.email);
    const base = `/v1/admin/hotels/${h.id}`;
    await o.patch(base, { status: 'active' });

    const add = (channel: string, checkIn: string, checkOut: string, amountPaise: number) => o.post(`${base}/stays`, { channel, checkIn, checkOut, amountPaise });
    await add('direct', '2026-11-02', '2026-11-04', 700000);
    await add('direct', '2026-11-10', '2026-11-11', 350000);
    await add('booking_com', '2026-11-05', '2026-11-07', 800000);
    await add('mmt', '2026-11-20', '2026-11-21', 400000);
    await add('walk_in', '2026-11-21', '2026-11-22', 300000);
    await add('direct', '2026-10-30', '2026-11-01', 999); // outside range

    const sessionId = 'dash-session-1';
    await client().post(`/v1/public/hotels/${h.slug}/visits`, { sessionId, src: 'qr' });
    await client().post(`/v1/public/hotels/${h.slug}/visits`, { sessionId: 'dash-session-2', referrer: 'https://www.google.com/' });
    await client().post(`/v1/public/hotels/${h.slug}/booking-requests`, { sessionId, submit: true });

    await client().post(`/v1/public/hotels/${h.slug}/reviews`, { ratingOverall: 4 });
    await client().post(`/v1/public/hotels/${h.slug}/reviews`, { ratingOverall: 2 });

    const [offer] = await db.insert(offers).values({ hotelId: h.id, title: 'Breakfast', kind: 'freebie' }).returning();
    const g = await upsertGuest(db, '+919700000001');
    await db.insert(rewardCodes).values([
      { hotelId: h.id, offerId: offer!.id, guestId: g.id, code: `T${Date.now()}A`, status: 'redeemed', redeemedAt: new Date() },
      { hotelId: h.id, offerId: offer!.id, guestId: g.id, code: `T${Date.now()}B` },
    ]);
    await db.insert(whatsappMessages).values([
      { hotelId: h.id, phoneE164: '+919700000001', direction: 'outbound', status: 'read' },
      { hotelId: h.id, phoneE164: '+919700000001', direction: 'outbound', status: 'delivered' },
      { hotelId: h.id, phoneE164: '+919700000001', direction: 'outbound', status: 'failed' },
      { hotelId: h.id, phoneE164: '+919700000001', direction: 'outbound', status: 'suppressed_opt_out' },
      { hotelId: h.id, phoneE164: '+919700000001', direction: 'inbound', status: 'received' },
    ]);

    const d = await o.get(`${base}/dashboard?from=2026-11-01&to=2026-11-30`);
    expect(d.status).toBe(200);
    expect(d.body.bookings).toMatchObject({ total: 5, direct: 2, ota: 2, other: 1, directShareOfDirectPlusOtaPct: 50, directRevenuePaise: 1050000, otaRevenuePaise: 1200000 });
    expect(d.body.bookings.byChannel.booking_com).toEqual({ stays: 1, revenuePaise: 800000, nights: 2 });

    // "now"-based sections use the default range (this month)
    const now = await o.get(`${base}/dashboard`);
    expect(now.body.reviews).toMatchObject({ pendingModeration: 2, newInRange: 2, averageRatingInRange: 3 });
    expect(now.body.rewardCodes).toMatchObject({ issued: 2, redeemed: 1, redemptionPct: 50, activeNow: 1 });
    expect(now.body.whatsapp).toMatchObject({ attempted: 3, read: 1, delivered: 1, failed: 1, suppressedOptOut: 1, deliveryRatePct: 66.7 });
    expect(now.body.traffic.bySource).toEqual({ qr_scan: 1, google: 1 });
    expect(now.body.bookingRequests).toMatchObject({ total: 1, byStatus: { submitted: 1 } });

    const funnel = await o.get(`${base}/metrics/funnel`);
    expect(funnel.body.items.find((x: { source: string }) => x.source === 'qr_scan')).toMatchObject({ visits: 1, bookClicks: 1, requestsSubmitted: 1, confirmed: 0 });

    const ts = await o.get(`${base}/metrics/timeseries?from=2026-11-01&to=2026-11-30&interval=week`);
    expect(ts.status).toBe(200);
    const totalDirect = ts.body.items.reduce((a: number, x: { directStays: number }) => a + x.directStays, 0);
    expect(totalDirect).toBeGreaterThanOrEqual(2);

    const roll = await o.get('/v1/admin/dashboard?from=2026-11-01&to=2026-11-30');
    expect(roll.body.items).toHaveLength(1);
    expect(roll.body.totals).toMatchObject({ directBookings: 2, otaBookings: 2, directSharePct: 50 });

    const x = client();
    await x.login(outsider.email);
    expect((await x.get(`${base}/dashboard`)).status).toBe(403);
    expect((await o.get(`${base}/dashboard?from=2026-12-01&to=2026-11-01`)).status).toBe(422);
  });

  it('rejects unsafe timezones', async () => {
    const owner = await makeUser();
    const h = await makeHotel();
    await addMember(h.id, owner.id, 'owner');
    const o = client();
    await o.login(owner.email);
    expect((await o.patch(`/v1/admin/hotels/${h.id}`, { timezone: "Asia/Kolkata'; drop table hotels; --" })).status).toBe(422);
    expect((await o.patch(`/v1/admin/hotels/${h.id}`, { timezone: 'Asia/Kolkata' })).status).toBe(200);
  });
});
