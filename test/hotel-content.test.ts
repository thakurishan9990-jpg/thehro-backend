import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { amenities } from '../src/db/schema.js';
import { addMember, client, db, fakeStorage, makeHotel, makeUser, revalidated, sql } from './helpers.js';

afterAll(() => sql.end());

beforeAll(async () => {
  await db
    .insert(amenities)
    .values([
      { code: 'wifi', label: 'Wi-Fi', scope: 'both' },
      { code: 'parking', label: 'Parking', scope: 'hotel' },
      { code: 'balcony', label: 'Balcony', scope: 'room' },
    ])
    .onConflictDoNothing();
});

async function ownerSetup() {
  const owner = await makeUser();
  const staff = await makeUser();
  const h = await makeHotel();
  await addMember(h.id, owner.id, 'owner');
  await addMember(h.id, staff.id, 'staff');
  const o = client();
  await o.login(owner.email);
  const s = client();
  await s.login(staff.email);
  return { h, o, s, base: `/v1/admin/hotels/${h.id}` };
}

describe('hotel profile', () => {
  it('owner edits profile; staff can read but not edit; public page updates and revalidates', async () => {
    const { h, o, s, base } = await ownerSetup();

    expect((await s.get(base)).status).toBe(200);
    expect((await s.patch(base, { tagline: 'nope' })).status).toBe(403);

    const res = await o.patch(base, {
      tagline: 'Pine views',
      contactPhoneE164: '+91 98765 43210',
      upiVpa: 'hotel.pay@okaxis',
      checkInTime: '13:00',
      latitude: 31.1048,
      houseRules: ['No smoking', 'Quiet after 10 PM'],
      directBookingPerks: [{ title: 'Pay by UPI' }],
      status: 'active',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tagline: 'Pine views', contactPhoneE164: '+919876543210', latitude: 31.1048, checkInTime: '13:00' });
    expect(revalidated).toContain(h.slug);

    const pub = await client().get(`/v1/public/hotels/${h.slug}`);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ tagline: 'Pine views', houseRules: ['No smoking', 'Quiet after 10 PM'], payment: { upiVpa: 'hotel.pay@okaxis' } });
  });

  it('validates fields with clear errors', async () => {
    const { o, base } = await ownerSetup();
    const bad = await o.patch(base, { contactPhoneE164: '98765', upiVpa: 'not-upi', checkInTime: '25:00' });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body.error.fields)).toEqual(expect.arrayContaining(['contactPhoneE164', 'upiVpa', 'checkInTime']));
  });

  it('draft hotels are hidden from the public; owners cannot archive', async () => {
    const { h, o, base } = await ownerSetup();
    expect((await client().get(`/v1/public/hotels/${h.slug}`)).status).toBe(404); // makeHotel = draft
    expect((await o.patch(base, { status: 'archived' })).status).toBe(403);
  });

  it('slug change is checked for clashes', async () => {
    const { o, base } = await ownerSetup();
    const other = await makeHotel();
    expect((await o.patch(base, { slug: other.slug })).status).toBe(409);
  });

  it('sets hotel amenities, rejecting room-only and unknown codes', async () => {
    const { o, base } = await ownerSetup();
    expect((await o.put(`${base}/amenities`, { items: [{ code: 'balcony' }] })).status).toBe(422);
    expect((await o.put(`${base}/amenities`, { items: [{ code: 'jacuzzi' }] })).status).toBe(422);
    const ok = await o.put(`${base}/amenities`, { items: [{ code: 'parking', note: '2 cars' }, { code: 'wifi' }] });
    expect(ok.status).toBe(200);
    expect(ok.body.items.map((a: { code: string }) => a.code)).toEqual(['parking', 'wifi']);
  });
});

describe('creating hotels', () => {
  it('only platform admins create hotels, optionally with an owner', async () => {
    const admin = await makeUser({ admin: true });
    const owner = await makeUser();
    const a = client();
    await a.login(admin.email);
    const o = client();
    await o.login(owner.email);

    expect((await o.post('/v1/admin/hotels', { slug: 'nope-hotel', name: 'Nope' })).status).toBe(403);
    const slug = `new-${Date.now()}`;
    const created = await a.post('/v1/admin/hotels', { slug, name: 'New Hotel', ownerUserId: owner.id });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('draft');

    const mine = await o.get('/v1/admin/hotels');
    expect(mine.body.items.map((x: { slug: string }) => x.slug)).toContain(slug);
    expect((await a.post('/v1/admin/hotels', { slug, name: 'Dup' })).status).toBe(409);
  });
});

describe('room types', () => {
  it('creates, updates, orders and archives rooms; public sees only active ones', async () => {
    const { h, o, s, base } = await ownerSetup();
    await o.patch(base, { status: 'active' });

    expect((await s.post(`${base}/room-types`, { name: 'X', basePricePaise: 100 })).status).toBe(403);
    expect((await o.post(`${base}/room-types`, { name: 'Bad', basePricePaise: 1000, directPricePaise: 2000 })).status).toBe(422);

    const a = await o.post(`${base}/room-types`, { name: 'Deluxe Valley Room', basePricePaise: 350000, directPricePaise: 315000, amenityCodes: ['wifi', 'balcony'] });
    expect(a.status).toBe(201);
    expect(a.body.slug).toBe('deluxe-valley-room');
    expect(a.body.amenities.map((x: { code: string }) => x.code)).toEqual(['wifi', 'balcony']);
    const b = await o.post(`${base}/room-types`, { name: 'Deluxe Valley Room', basePricePaise: 400000 });
    expect(b.body.slug).toBe('deluxe-valley-room-2'); // auto de-duplicated
    expect((await o.post(`${base}/room-types`, { name: 'Bad', basePricePaise: 1, amenityCodes: ['parking'] })).status).toBe(422); // hotel-only amenity

    const up = await o.patch(`${base}/room-types/${a.body.id}`, { directPricePaise: 300000, maxAdults: 3 });
    expect(up.body).toMatchObject({ directPricePaise: 300000, maxAdults: 3 });
    // direct price can't exceed the existing base price
    expect((await o.patch(`${base}/room-types/${a.body.id}`, { directPricePaise: 999999 })).status).toBe(422);

    await o.put(`${base}/room-types/order`, { ids: [b.body.id, a.body.id] });
    await o.patch(`${base}/room-types/${b.body.id}`, { status: 'hidden' });

    let pub = await client().get(`/v1/public/hotels/${h.slug}`);
    expect(pub.body.rooms.map((r: { id: string }) => r.id)).toEqual([a.body.id]);
    expect(pub.body.rooms[0]).not.toHaveProperty('inventoryCount'); // internal fields not exposed

    expect((await o.del(`${base}/room-types/${a.body.id}`)).status).toBe(204);
    expect((await o.del(`${base}/room-types/${a.body.id}`)).status).toBe(404);
    pub = await client().get(`/v1/public/hotels/${h.slug}`);
    expect(pub.body.rooms).toEqual([]);
    expect((await s.get(`${base}/room-types`)).body.items.map((r: { id: string }) => r.id)).toEqual([b.body.id]);
  });

  it("cannot touch another hotel's rooms", async () => {
    const one = await ownerSetup();
    const two = await ownerSetup();
    const room = await one.o.post(`${one.base}/room-types`, { name: 'Room', basePricePaise: 1000 });
    expect((await two.o.patch(`${two.base}/room-types/${room.body.id}`, { name: 'Hacked' })).status).toBe(404);
    expect((await two.o.patch(`${one.base}/room-types/${room.body.id}`, { name: 'Hacked' })).status).toBe(403);
  });
});

describe('photos', () => {
  it('upload → register → reorder → cover → delete', async () => {
    const { h, o, s, base } = await ownerSetup();
    await o.patch(base, { status: 'active' });

    expect((await s.post(`${base}/media/upload-url`, { contentType: 'image/jpeg' })).status).toBe(403);
    expect((await o.post(`${base}/media/upload-url`, { contentType: 'application/pdf' })).status).toBe(422);

    const keys: string[] = [];
    for (let i = 0; i < 3; i++) {
      const up = await o.post(`${base}/media/upload-url`, { contentType: 'image/webp' });
      expect(up.status).toBe(200);
      expect(up.body.storageKey).toMatch(new RegExp(`^hotels/${h.id}/gallery/.+\\.webp$`));
      keys.push(up.body.storageKey);
    }
    const ids: string[] = [];
    for (const k of keys) ids.push((await o.post(`${base}/media`, { storageKey: k, altText: 'view' })).body.id);

    // Foreign keys are refused
    expect((await o.post(`${base}/media`, { storageKey: 'hotels/someone-else/gallery/x.jpg' })).status).toBe(422);

    let pub = await client().get(`/v1/public/hotels/${h.slug}`);
    expect(pub.body.gallery.map((g: { id: string }) => g.id)).toEqual(ids);
    expect(pub.body.gallery[0].isCover).toBe(true);
    expect(pub.body.gallery[0].url).toBe(`https://storage.test/public/${keys[0]}`);

    const reordered = await o.put(`${base}/media/order`, { ids: [ids[2], ids[0], ids[1]] });
    expect(reordered.body.items[0]).toMatchObject({ id: ids[2], isCover: true });
    expect((await o.put(`${base}/media/order`, { ids: [ids[0]] })).status).toBe(422); // must list all

    await o.patch(`${base}/media/${ids[1]}`, { isCover: true });
    pub = await client().get(`/v1/public/hotels/${h.slug}`);
    expect(pub.body.gallery.filter((g: { isCover: boolean }) => g.isCover).map((g: { id: string }) => g.id)).toEqual([ids[1]]);

    expect((await o.del(`${base}/media/${ids[1]}`)).status).toBe(204);
    expect(fakeStorage.removed).toContain(keys[1]);
    pub = await client().get(`/v1/public/hotels/${h.slug}`);
    expect(pub.body.gallery).toHaveLength(2);
    expect(pub.body.gallery.filter((g: { isCover: boolean }) => g.isCover)).toHaveLength(1); // cover promoted
  });

  it('room photos attach to the room on the public page', async () => {
    const { h, o, base } = await ownerSetup();
    await o.patch(base, { status: 'active' });
    const room = await o.post(`${base}/room-types`, { name: 'Suite', basePricePaise: 500000 });
    const up = await o.post(`${base}/media/upload-url`, { contentType: 'image/jpeg', roomTypeId: room.body.id });
    await o.post(`${base}/media`, { storageKey: up.body.storageKey, roomTypeId: room.body.id });
    const pub = await client().get(`/v1/public/hotels/${h.slug}`);
    expect(pub.body.gallery).toHaveLength(0);
    expect(pub.body.rooms[0].photos).toHaveLength(1);
  });
});
