import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offers, rewardCodes, stays, whatsappMessages, whatsappOptOuts, whatsappTemplates } from '../src/db/schema.js';
import { flushBackground } from '../src/lib/background.js';
import { addMember, app, client, db, makeHotel, makeUser, sql, whatsapp } from './helpers.js';

afterAll(() => sql.end());

beforeAll(async () => {
  // Platform default reward template, approved with the provider.
  await db.insert(whatsappTemplates).values({
    hotelId: null,
    purpose: 'review_reward',
    providerTemplateName: 'review_reward_v1',
    approvalStatus: 'approved',
    body: 'Thanks for staying at {{hotel_name}}! {{offer}}. Code {{code}}: {{link}} Reply STOP to opt out.',
    variables: ['hotel_name', 'offer', 'code', 'link'],
  });
});

let phoneSeq = 9000000000;
const newPhone = () => `+91${phoneSeq++}`;

async function setup() {
  const owner = await makeUser();
  const staff = await makeUser();
  const h = await makeHotel();
  await addMember(h.id, owner.id, 'owner');
  await addMember(h.id, staff.id, 'staff');
  const o = client();
  await o.login(owner.email);
  const s = client();
  await s.login(staff.email);
  const base = `/v1/admin/hotels/${h.id}`;
  await o.patch(base, { status: 'active' });
  const offer = await o.post(`${base}/offers`, { title: 'Free breakfast on your next direct stay', kind: 'freebie' });
  expect(offer.status).toBe(201);
  return { h, o, s, base, owner, offerId: offer.body.id as string };
}

async function newCard(o: ReturnType<typeof client>, base: string) {
  const label = `b${Math.random().toString(36).slice(2, 8)}`;
  await o.post(`${base}/qr-cards/batches`, { count: 1, label });
  const list = await o.get(`${base}/qr-cards?batch=${label}`);
  return list.body.items[0] as { id: string; code: string; url: string };
}

describe('QR card → review → reward code → WhatsApp', () => {
  it('runs the whole guest journey', async () => {
    const { h, o, s, base } = await setup();

    // Print batch + CSV export
    const batch = await o.post(`${base}/qr-cards/batches`, { count: 3, label: 'Dec-2026' });
    expect(batch.body.created).toBe(3);
    const csv = await app.request(`${base}/qr-cards/batches/Dec-2026/export`, { headers: { cookie: '' } });
    expect(csv.status).toBe(401); // needs login
    const card = (await o.get(`${base}/qr-cards?batch=Dec-2026`)).body.items[0];
    expect(card.url).toBe(`http://localhost:3000/c/${card.code}`);

    // Guest scans
    const scan = await client().get(`/v1/public/cards/${card.code.toLowerCase()}`);
    expect(scan.body).toMatchObject({ canReview: true, hotel: { slug: h.slug } });

    // Validation: opt-in needs a phone
    const bad = await client().post(`/v1/public/hotels/${h.slug}/reviews`, { cardCode: card.code, ratingOverall: 5, whatsappOptIn: true });
    expect(bad.status).toBe(422);

    const phone = newPhone();
    const sentBefore = whatsapp.sent.length;
    const rv = await client().post(`/v1/public/hotels/${h.slug}/reviews`, {
      cardCode: card.code,
      ratingOverall: 2, // a low rating still earns the reward — no review-gating
      subRatings: { cleanliness: 2, staff: 4 },
      body: 'Room was cold',
      guestName: 'Asha Verma',
      phone,
      whatsappOptIn: true,
    });
    expect(rv.status).toBe(201);
    expect(rv.body).toMatchObject({ verified: true, rewardOnWhatsapp: true });
    await flushBackground();

    // Code issued + WhatsApp sent with the code and a tracked link
    const codes = await db.select().from(rewardCodes).where(eq(rewardCodes.reviewId, rv.body.id));
    expect(codes).toHaveLength(1);
    const sent = whatsapp.sent.slice(sentBefore);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(phone);
    expect(sent[0]!.templateName).toBe('review_reward_v1');
    const code = codes[0]!.code;
    expect(sent[0]!.renderedBody).toContain(`${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`);
    const link = sent[0]!.bodyParams[3]!;
    expect(link).toMatch(/^http:\/\/api\.test\/r\/\w{7}$/);

    // Same card can't be used twice
    expect((await client().post(`/v1/public/hotels/${h.slug}/reviews`, { cardCode: card.code, ratingOverall: 5 })).status).toBe(409);
    expect((await client().get(`/v1/public/cards/${card.code}`)).body).toMatchObject({ canReview: false, reason: 'already_reviewed' });

    // Not public until approved
    expect((await client().get(`/v1/public/hotels/${h.slug}/reviews`)).body.items).toHaveLength(0);
    expect((await s.get(`${base}/reviews?moderation=pending`)).body.items).toHaveLength(1);
    expect((await s.patch(`${base}/reviews/${rv.body.id}`, { moderationStatus: 'approved' })).status).toBe(200);
    const pub = await client().get(`/v1/public/hotels/${h.slug}/reviews`);
    expect(pub.body.items[0]).toMatchObject({ guestName: 'Asha', ratingOverall: 2 }); // first name only
    expect(pub.body.items[0]).not.toHaveProperty('phone');
    expect((await client().get(`/v1/public/hotels/${h.slug}`)).body.rating).toEqual({ count: 1, average: 2 });

    // Guest taps the WhatsApp link → redirected into the site with tracking
    const redirect = await app.request(new URL(link).pathname);
    expect(redirect.status).toBe(302);
    const target = new URL(redirect.headers.get('location')!);
    expect(target.pathname).toBe(`/h/${h.slug}`);
    expect(target.searchParams.get('code')).toBe(code);
    const tl = target.searchParams.get('tl')!;

    const sessionId = `sess-${Math.random().toString(36).slice(2)}`;
    const visit = await client().post(`/v1/public/hotels/${h.slug}/visits`, { sessionId, trackedLinkCode: tl });
    expect(visit.body.source).toBe('whatsapp');

    // Public code check
    expect((await client().get(`/v1/public/hotels/${h.slug}/reward-codes/${code.toLowerCase()}`)).body).toMatchObject({ valid: true });

    // Books direct with the code
    const room = await o.post(`${base}/room-types`, { name: 'Valley Room', basePricePaise: 400000, directPricePaise: 350000 });
    const g = client();
    const br = await g.post(`/v1/public/hotels/${h.slug}/booking-requests`, { sessionId, roomTypeId: room.body.id, checkIn: '2027-02-10', checkOut: '2027-02-13', rewardCode: code });
    expect(br.status).toBe(201);
    expect(br.body).toMatchObject({ status: 'clicked', nights: 3, quotedAmountPaise: 1050000 });
    const upd = await app.request(`/v1/public/booking-requests/${br.body.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-edit-token': br.body.editToken },
      body: JSON.stringify({ guestName: 'Asha', phone, contactMethod: 'whatsapp', submit: true }),
    });
    expect((await upd.json()).status).toBe('submitted');
    // wrong token
    expect((await app.request(`/v1/public/booking-requests/${br.body.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-edit-token': 'nope' }, body: '{}' })).status).toBe(404);

    // Staff confirms → direct stay, code redeemed
    const inbox = await s.get(`${base}/booking-requests?status=submitted`);
    expect(inbox.body.items[0]).toMatchObject({ id: br.body.id, source: 'whatsapp' });
    expect(inbox.body.items[0]).not.toHaveProperty('editTokenHash');
    const conf = await s.patch(`${base}/booking-requests/${br.body.id}`, { status: 'confirmed', bookingRef: 'DIR-001' });
    expect(conf.status).toBe(200);
    const [stay] = await db.select().from(stays).where(eq(stays.id, conf.body.stayId));
    expect(stay).toMatchObject({ channel: 'direct', bookingRef: 'DIR-001', amountPaise: 1050000, nights: 3 });
    const [after] = await db.select().from(rewardCodes).where(eq(rewardCodes.code, code));
    expect(after!.status).toBe('redeemed');
    expect((await client().get(`/v1/public/hotels/${h.slug}/reward-codes/${code}`)).body).toMatchObject({ valid: false, reason: 'redeemed' });
    expect((await s.patch(`${base}/booking-requests/${br.body.id}`, { status: 'confirmed' })).status).toBe(409);
  });

  it('verifies by booking reference, or by staff; unverified reviews get nothing', async () => {
    const { h, o, s, base } = await setup();
    await s.post(`${base}/stays`, { bookingRef: 'BKG-123', channel: 'booking_com', checkIn: '2026-11-01', checkOut: '2026-11-03' });

    const phone = newPhone();
    const ok = await client().post(`/v1/public/hotels/${h.slug}/reviews`, { bookingRef: 'BKG-123', ratingOverall: 5, phone, whatsappOptIn: true });
    expect(ok.body.verified).toBe(true);
    // the same booking can't verify a second review
    const again = await client().post(`/v1/public/hotels/${h.slug}/reviews`, { bookingRef: 'BKG-123', ratingOverall: 5 });
    expect(again.body.verified).toBe(false);

    const phone2 = newPhone();
    const un = await client().post(`/v1/public/hotels/${h.slug}/reviews`, { bookingRef: 'NOPE', ratingOverall: 4, phone: phone2, whatsappOptIn: true });
    expect(un.body.verified).toBe(false);
    await flushBackground();
    expect(await db.select().from(rewardCodes).where(eq(rewardCodes.reviewId, un.body.id))).toHaveLength(0);

    // Staff checks it manually → reward goes out
    await s.patch(`${base}/reviews/${un.body.id}`, { verificationStatus: 'verified' });
    await flushBackground();
    expect(await db.select().from(rewardCodes).where(eq(rewardCodes.reviewId, un.body.id))).toHaveLength(1);
    void o;
  });

  it('one code per guest per offer (maxPerGuest)', async () => {
    const { h, o, base } = await setup();
    const phone = newPhone();
    for (let i = 0; i < 2; i++) {
      const card = await newCard(o, base);
      await client().post(`/v1/public/hotels/${h.slug}/reviews`, { cardCode: card.code, ratingOverall: 5, phone, whatsappOptIn: true });
    }
    await flushBackground();
    const codes = await db.select().from(rewardCodes).where(eq(rewardCodes.hotelId, h.id));
    expect(codes).toHaveLength(1);
  });
});

describe('WhatsApp opt-out, webhooks, templates', () => {
  it('STOP reply blocks future messages; START re-subscribes', async () => {
    const { h, o, base } = await setup();
    const phone = newPhone();
    const hook = (body: unknown, secret = 'test-webhook-secret') =>
      app.request(`/webhooks/whatsapp?secret=${secret}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    expect((await hook({}, 'wrong-secret-xxxxxxx')).status).toBe(401);
    expect((await hook({ inbound: [{ from: phone.slice(1), text: ' stop ' }] })).status).toBe(200);
    expect(await db.select().from(whatsappOptOuts).where(eq(whatsappOptOuts.phoneE164, phone))).toHaveLength(1);

    const card = await newCard(o, base);
    const before = whatsapp.sent.length;
    const rv = await client().post(`/v1/public/hotels/${h.slug}/reviews`, { cardCode: card.code, ratingOverall: 5, phone, whatsappOptIn: true });
    await flushBackground();
    expect(whatsapp.sent.length).toBe(before); // nothing sent
    const [msg] = await db.select().from(whatsappMessages).where(eq(whatsappMessages.reviewId, rv.body.id));
    expect(msg!.status).toBe('suppressed_opt_out'); // but logged

    await hook({ inbound: [{ from: phone, text: 'START' }] });
    expect(await db.select().from(whatsappOptOuts).where(eq(whatsappOptOuts.phoneE164, phone))).toHaveLength(0);
  });

  it('delivery statuses update the log and never go backwards', async () => {
    const { h, o, s, base } = await setup();
    const card = await newCard(o, base);
    const rv = await client().post(`/v1/public/hotels/${h.slug}/reviews`, { cardCode: card.code, ratingOverall: 4, phone: newPhone(), whatsappOptIn: true });
    await flushBackground();
    const [msg] = await db.select().from(whatsappMessages).where(and(eq(whatsappMessages.reviewId, rv.body.id), eq(whatsappMessages.status, 'sent')));
    const send = (status: string) =>
      app.request('/webhooks/whatsapp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': 'test-webhook-secret' },
        body: JSON.stringify({ statuses: [{ id: msg!.providerMessageId, status }] }),
      });
    await send('read');
    await send('delivered'); // late, out of order
    const detail = await s.get(`${base}/whatsapp/messages/${msg!.id}`);
    expect(detail.body.status).toBe('read');
    expect(detail.body.deliveredAt).not.toBeNull();
    expect(detail.body.events.map((e: { event: string }) => e.event)).toEqual(['read', 'delivered']);
  });

  it('hotel templates need STOP + code, start as draft, and only the Thehro team approves', async () => {
    const { o, base } = await setup();
    const admin = await makeUser({ admin: true });
    const a = client();
    await a.login(admin.email);

    expect((await o.post(`${base}/whatsapp/templates`, { purpose: 'review_reward', body: 'Hi {{hotel_name}}, your code {{code}}' })).status).toBe(422); // no STOP
    const t = await o.post(`${base}/whatsapp/templates`, { purpose: 'review_reward', body: 'Namaste! {{hotel_name}} thanks you. Code {{code}} → {{link}}. Reply STOP to opt out.' });
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ approvalStatus: 'draft', variables: ['hotel_name', 'code', 'link'] });

    let list = await o.get(`${base}/whatsapp/templates`);
    expect(list.body.inUse.review_reward).not.toBe(t.body.id); // still the platform default

    expect((await o.patch(`${base}/whatsapp/templates/${t.body.id}`, { approvalStatus: 'approved' })).status).toBe(403);
    expect((await a.patch(`${base}/whatsapp/templates/${t.body.id}`, { approvalStatus: 'approved', providerTemplateName: 'hotel_x_reward' })).status).toBe(200);
    list = await o.get(`${base}/whatsapp/templates`);
    expect(list.body.inUse.review_reward).toBe(t.body.id);
    expect((await o.patch(`${base}/whatsapp/templates/${t.body.id}`, { body: 'changed text with STOP {{code}}' })).status).toBe(409);

    const preview = await o.post(`${base}/whatsapp/templates/${t.body.id}/preview`);
    expect(preview.body.text).toContain('DEOD-7K4P-Q2');
  });

  it('without a configured provider, failures are logged clearly', async () => {
    const { NotConfiguredProvider } = await import('../src/domain/whatsapp/provider.js');
    const { sendTemplateMessage } = await import('../src/domain/whatsapp/send.js');
    const h = await makeHotel();
    const m = await sendTemplateMessage(
      { db, provider: new NotConfiguredProvider() },
      { hotelId: h.id, phone: newPhone(), purpose: 'review_reward', vars: { hotel_name: 'x', offer: 'y', code: 'z', link: 'l' }, skipConsentCheck: true },
    );
    expect(m).toMatchObject({ status: 'failed', errorCode: 'provider_not_configured' });
  });
});

describe('stays CSV import', () => {
  it('imports OTA bookings, updates existing refs, reports bad rows', async () => {
    const { o, base } = await setup();
    const csv = [
      'Booking Ref,Channel,Check In,Check Out,Amount,Guest Name,Guest Phone',
      'BK1,Booking.com,2026-12-01,2026-12-03,"₹7,000",Ravi,+919811111111',
      'MMT9,MakeMyTrip,2026-12-05,2026-12-06,3500,,',
      'BAD1,carrier-pigeon,2026-12-05,2026-12-06,,,',
      'BAD2,direct,2026-12-07,2026-12-07,,,',
    ].join('\r\n');
    const res = await app.request(`${base}/stays/import`, { method: 'POST', body: csv, headers: { cookie: o.cookie() } });
    const body = await res.json();
    expect(body).toMatchObject({ imported: 2, failed: 2 });
    expect(body.errors.map((e: { row: number }) => e.row)).toEqual([4, 5]);

    // re-import updates instead of duplicating
    const again = await app.request(`${base}/stays/import`, { method: 'POST', body: 'booking_ref,channel,check_in,check_out,amount\nBK1,booking.com,2026-12-01,2026-12-04,9000\n', headers: { cookie: o.cookie() } });
    expect((await again.json()).imported).toBe(1);
    const list = await o.get(`${base}/stays?channel=booking_com`);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ amountPaise: 900000, nights: 3 });
  });
});

void offers;
