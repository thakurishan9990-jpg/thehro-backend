import { createHmac, randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { offers, rewardCodes, reviews, whatsappConsents, whatsappMessages } from '../src/db/schema.js';
import { formatCode } from '../src/domain/rewards.js';
import { MetaCloudProvider } from '../src/domain/whatsapp/provider.js';
import { flushBackground } from '../src/lib/background.js';
import { addMember, client, config, db, deps, makeHotel, makeUser, sql, whatsapp } from './helpers.js';

afterAll(() => sql.end());

const BUSINESS = '+15550001111';
const claimApp = createApp({ ...deps, config: { ...config, WHATSAPP_REWARD_MODE: 'click_to_chat', WHATSAPP_BUSINESS_NUMBER: BUSINESS } });
const newPhone = () => `+9198${String(randomInt(10_000_000, 99_999_999))}`;
const hook = (target: { request: typeof claimApp.request }, body: unknown) =>
  target.request('/webhooks/whatsapp?secret=test-webhook-secret', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function setup() {
  const owner = await makeUser();
  const h = await makeHotel();
  await addMember(h.id, owner.id, 'owner');
  const o = client(claimApp);
  await o.login(owner.email);
  const base = `/v1/admin/hotels/${h.id}`;
  await o.patch(base, { status: 'active' });
  await db.insert(offers).values({ hotelId: h.id, title: '10% off your next stay', kind: 'percent_off', value: 10 });
  return { h, o, base };
}

describe('free "REWARD <code>" WhatsApp claim', () => {
  it('gives a wa.me link, then replies with the reward when the guest messages', async () => {
    const { h, o, base } = await setup();
    await o.post(`${base}/stays`, { bookingRef: 'CLM-1', channel: 'booking_com', checkIn: '2026-11-01', checkOut: '2026-11-03' });
    const rv = await client(claimApp).post(`/v1/public/hotels/${h.slug}/reviews`, { bookingRef: 'CLM-1', ratingOverall: 2, guestName: 'Ravi Kumar' });
    expect(rv.status).toBe(201);
    expect(rv.body.verified).toBe(true);
    const claim = rv.body.whatsappClaim;
    expect(claim.url).toMatch(/^https:\/\/wa\.me\/15550001111\?text=REWARD%20[A-Z0-9]{8}$/);
    await flushBackground();

    const phone = newPhone();
    const before = whatsapp.texts.length;
    expect((await hook(claimApp, { inbound: [{ from: phone.slice(1), text: claim.text }] })).status).toBe(200);
    expect(whatsapp.texts.length).toBe(before + 1);
    const [code] = await db.select().from(rewardCodes).where(eq(rewardCodes.reviewId, rv.body.id));
    const reply = whatsapp.texts.at(-1)!;
    expect(reply.to).toBe(phone);
    expect(reply.body).toContain(formatCode(code!.code)); // rating 2 still gets the reward
    expect(whatsapp.sent.some((m) => m.to === phone)).toBe(false); // no paid template used

    const [consent] = await db.select().from(whatsappConsents).where(eq(whatsappConsents.phoneE164, phone));
    expect(consent!.source).toBe('click_to_chat');
    const [logged] = await db.select().from(whatsappMessages).where(and(eq(whatsappMessages.rewardCodeId, code!.id), eq(whatsappMessages.direction, 'outbound')));
    expect(logged!.status).toBe('sent');

    // Someone else with the same link gets turned away; unknown codes get no reply at all.
    await hook(claimApp, { inbound: [{ from: newPhone().slice(1), text: claim.text }] });
    expect(whatsapp.texts.at(-1)!.body).toContain('another phone number');
    const n = whatsapp.texts.length;
    await hook(claimApp, { inbound: [{ from: newPhone().slice(1), text: 'REWARD ZZZZZZZZ' }] });
    expect(whatsapp.texts.length).toBe(n);
  });

  it('tells an unverified guest to wait, then sends the code once staff verify', async () => {
    const { h, o, base } = await setup();
    const rv = await client(claimApp).post(`/v1/public/hotels/${h.slug}/reviews`, { ratingOverall: 5 });
    expect(rv.body.verified).toBe(false);
    const phone = newPhone();
    await hook(claimApp, { inbound: [{ from: phone.slice(1), text: rv.body.whatsappClaim.text.toLowerCase() }] });
    expect(whatsapp.texts.at(-1)!.body).toContain('once it is verified');

    expect((await o.patch(`${base}/reviews/${rv.body.id}`, { verificationStatus: 'verified' })).status).toBe(200);
    await flushBackground();
    const [code] = await db.select().from(rewardCodes).where(eq(rewardCodes.reviewId, rv.body.id));
    expect(whatsapp.texts.at(-1)).toMatchObject({ to: phone });
    expect(whatsapp.texts.at(-1)!.body).toContain(formatCode(code!.code));
    const [r] = await db.select().from(reviews).where(eq(reviews.id, rv.body.id));
    expect(r!.whatsappClaimedAt).not.toBeNull();
  });

  it('no claim link when the business number is not configured', async () => {
    const { h } = await setup();
    const { app } = await import('./helpers.js');
    const rv = await client(app).post(`/v1/public/hotels/${h.slug}/reviews`, { ratingOverall: 4 });
    expect(rv.body.whatsappClaim).toBeNull();
  });
});

describe('Meta Cloud API', () => {
  it('answers the webhook verification handshake', async () => {
    const ok = await claimApp.request('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-webhook-secret&hub.challenge=12345');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('12345');
    expect((await claimApp.request('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1')).status).toBe(403);
  });

  it('checks the signature when an app secret is set', async () => {
    const signed = createApp({ ...deps, config: { ...config, WHATSAPP_APP_SECRET: 'app-secret' } });
    const body = JSON.stringify({ statuses: [] });
    const send = (sig: string) =>
      signed.request('/webhooks/whatsapp?secret=test-webhook-secret', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body });
    expect((await send('sha256=bad')).status).toBe(401);
    expect((await send(`sha256=${createHmac('sha256', 'app-secret').update(body).digest('hex')}`)).status).toBe(200);
  });

  it('builds Graph API requests and reads Meta webhooks', async () => {
    const calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init!.body)), auth: new Headers(init!.headers).get('authorization') });
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.ABC' }] }), { headers: { 'content-type': 'application/json' } });
    });
    try {
      const meta = new MetaCloudProvider('token-x', '1234567890', 'v23.0');
      expect(await meta.sendText('+919812345678', 'hi')).toEqual({ providerMessageId: 'wamid.ABC' });
      await meta.send({ to: '+919812345678', templateName: 'review_reward', language: 'en', bodyParams: ['Asha', 'DEOD-7K4P-Q2'], renderedBody: '' });
      expect(calls[0]).toMatchObject({
        url: 'https://graph.facebook.com/v23.0/1234567890/messages',
        auth: 'Bearer token-x',
        body: { messaging_product: 'whatsapp', to: '919812345678', type: 'text', text: { body: 'hi' } },
      });
      expect(calls[1]!.body.template).toEqual({
        name: 'review_reward',
        language: { code: 'en' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: 'DEOD-7K4P-Q2' }] }],
      });

      spy.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 131030, message: 'Recipient not in allowed list' } }), { status: 400 }));
      await expect(meta.sendText('+919812345678', 'hi')).rejects.toMatchObject({ code: 'meta_131030' });
    } finally {
      spy.mockRestore();
    }

    const parsed = new MetaCloudProvider('t', 'p', 'v23.0').parseWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [{ from: '919812345678', id: 'wamid.IN', type: 'text', text: { body: 'REWARD ABCD2345' } }],
                statuses: [
                  { id: 'wamid.OUT', status: 'read', timestamp: '1766120000' },
                  { id: 'wamid.BAD', status: 'failed', errors: [{ code: 131047, title: 'Re-engagement message' }] },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(parsed.inbound).toEqual([{ from: '919812345678', text: 'REWARD ABCD2345', providerMessageId: 'wamid.IN' }]);
    expect(parsed.statuses[0]).toMatchObject({ providerMessageId: 'wamid.OUT', status: 'read' });
    expect(parsed.statuses[1]).toMatchObject({ status: 'failed', errorCode: 'meta_131047', errorMessage: 'Re-engagement message' });
  });
});
