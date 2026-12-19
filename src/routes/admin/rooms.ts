import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../app.js';
import { requireHotelRole } from '../../auth/session.js';
import type { DbOrTx } from '../../db/client.js';
import { amenities, hotels, media, roomTypeAmenities, roomTypes } from '../../db/schema.js';
import { audit } from '../../lib/audit.js';
import { ApiError, notFound } from '../../lib/errors.js';
import type { Storage } from '../../lib/storage.js';
import { optText, Paise, Slug } from '../../lib/validation.js';
import { resolveAmenityCodes } from './hotels.js';

const RoomFields = z.object({
  name: z.string().trim().min(2).max(120),
  slug: Slug.optional(),
  description: optText(3000),
  basePricePaise: Paise,
  directPricePaise: Paise.nullable().optional(),
  maxAdults: z.number().int().min(1).max(20).optional(),
  maxChildren: z.number().int().min(0).max(20).optional(),
  bedType: optText(60),
  sizeSqft: z.number().int().min(1).max(100_000).nullable().optional(),
  inventoryCount: z.number().int().min(0).max(1000).nullable().optional(),
  status: z.enum(['active', 'hidden', 'archived']).optional(),
  sortOrder: z.number().int().optional(),
  amenityCodes: z.array(z.string()).max(60).optional(),
});

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'room';

function checkPrices(base: number | undefined, direct: number | null | undefined) {
  if (base !== undefined && direct != null && direct > base) {
    throw new ApiError(422, 'validation_failed', 'Direct price cannot be higher than the base price');
  }
}

export async function hotelSlug(db: DbOrTx, hotelId: string) {
  const [h] = await db.select({ slug: hotels.slug }).from(hotels).where(eq(hotels.id, hotelId));
  return h?.slug;
}

/** Rooms with their amenities and photos, in display order. Shared by admin + public endpoints. */
export async function loadRooms(db: DbOrTx, storage: Storage, hotelId: string, opts: { publicOnly: boolean }) {
  const rooms = await db
    .select()
    .from(roomTypes)
    .where(and(eq(roomTypes.hotelId, hotelId), opts.publicOnly ? eq(roomTypes.status, 'active') : ne(roomTypes.status, 'archived')))
    .orderBy(asc(roomTypes.sortOrder), asc(roomTypes.name));
  if (!rooms.length) return [];
  const ids = rooms.map((r) => r.id);
  const am = await db
    .select({ roomTypeId: roomTypeAmenities.roomTypeId, code: amenities.code, label: amenities.label, icon: amenities.icon })
    .from(roomTypeAmenities)
    .innerJoin(amenities, eq(amenities.id, roomTypeAmenities.amenityId))
    .where(inArray(roomTypeAmenities.roomTypeId, ids))
    .orderBy(asc(roomTypeAmenities.sortOrder));
  const photos = await db.select().from(media).where(inArray(media.roomTypeId, ids)).orderBy(asc(media.sortOrder), asc(media.createdAt));
  return rooms.map((r) => ({
    ...(opts.publicOnly ? publicRoom(r) : r),
    amenities: am.filter((a) => a.roomTypeId === r.id).map(({ roomTypeId: _, ...a }) => a),
    photos: photos.filter((p) => p.roomTypeId === r.id).map((p) => serializeMedia(p, storage)),
  }));
}

function publicRoom(r: typeof roomTypes.$inferSelect) {
  const { hotelId: _h, inventoryCount: _i, status: _s, sortOrder: _o, createdAt: _c, updatedAt: _u, ...rest } = r;
  return rest;
}

export function serializeMedia(m: typeof media.$inferSelect, storage: Storage) {
  return { id: m.id, url: storage.publicUrl(m.storageKey), altText: m.altText, caption: m.caption, width: m.width, height: m.height, isCover: m.isCover, sortOrder: m.sortOrder, roomTypeId: m.roomTypeId };
}

async function setRoomAmenities(tx: DbOrTx, roomTypeId: string, codes: string[]) {
  if (new Set(codes).size !== codes.length) throw new ApiError(422, 'validation_failed', 'Duplicate amenity');
  const ids = await resolveAmenityCodes(tx, codes, 'room');
  await tx.delete(roomTypeAmenities).where(eq(roomTypeAmenities.roomTypeId, roomTypeId));
  if (ids.length) await tx.insert(roomTypeAmenities).values(ids.map((amenityId, i) => ({ roomTypeId, amenityId, sortOrder: i })));
}

async function uniqueRoomSlug(db: DbOrTx, hotelId: string, base: string, exceptId?: string) {
  const rows = await db.select({ id: roomTypes.id, slug: roomTypes.slug }).from(roomTypes).where(eq(roomTypes.hotelId, hotelId));
  const taken = new Set(rows.filter((r) => r.id !== exceptId).map((r) => r.slug));
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  return slug;
}

/** Mounted at /admin/hotels/:hotelId */
export function roomRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  r.get('/room-types', staff, async (c) => {
    return c.json({ items: await loadRooms(c.get('db'), c.get('storage'), c.req.param('hotelId')!, { publicOnly: false }) });
  });

  r.post('/room-types', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const { amenityCodes, slug, ...fields } = RoomFields.parse(await c.req.json());
    checkPrices(fields.basePricePaise, fields.directPricePaise);
    const room = await db.transaction(async (tx) => {
      const finalSlug = slug ? slug : await uniqueRoomSlug(tx, hotelId, slugify(fields.name));
      if (slug && (await uniqueRoomSlug(tx, hotelId, slug)) !== slug) throw new ApiError(409, 'slug_taken', 'Another room already uses this slug');
      const [row] = await tx.insert(roomTypes).values({ ...fields, slug: finalSlug, hotelId }).returning();
      if (amenityCodes) await setRoomAmenities(tx, row!.id, amenityCodes);
      return row!;
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'room_type.create', entityType: 'room_type', entityId: room.id, diff: fields });
    const slugH = await hotelSlug(db, hotelId);
    if (slugH) c.get('revalidator').hotelChanged(slugH);
    const full = (await loadRooms(db, c.get('storage'), hotelId, { publicOnly: false })).find((x) => x.id === room.id);
    return c.json(full, 201);
  });

  // Set display order in one call: { ids: [roomTypeId, ...] }
  r.put('/room-types/order', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).parse(await c.req.json());
    await db.transaction(async (tx) => {
      const owned = await tx.select({ id: roomTypes.id }).from(roomTypes).where(and(eq(roomTypes.hotelId, hotelId), inArray(roomTypes.id, ids)));
      if (owned.length !== new Set(ids).size) throw notFound('Room type');
      for (const [i, id] of ids.entries()) await tx.update(roomTypes).set({ sortOrder: i }).where(eq(roomTypes.id, id));
    });
    const slugH = await hotelSlug(db, hotelId);
    if (slugH) c.get('revalidator').hotelChanged(slugH);
    return c.json({ items: await loadRooms(db, c.get('storage'), hotelId, { publicOnly: false }) });
  });

  r.get('/room-types/:roomTypeId', staff, async (c) => {
    const items = await loadRooms(c.get('db'), c.get('storage'), c.req.param('hotelId')!, { publicOnly: false });
    const room = items.find((x) => x.id === c.req.param('roomTypeId'));
    if (!room) throw notFound('Room type');
    return c.json(room);
  });

  r.patch('/room-types/:roomTypeId', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const roomTypeId = c.req.param('roomTypeId')!;
    const body = RoomFields.partial().parse(await c.req.json());
    const { amenityCodes, ...fields } = body;
    await db.transaction(async (tx) => {
      const [cur] = await tx.select().from(roomTypes).where(and(eq(roomTypes.id, roomTypeId), eq(roomTypes.hotelId, hotelId)));
      if (!cur) throw notFound('Room type');
      checkPrices(fields.basePricePaise ?? cur.basePricePaise, fields.directPricePaise === undefined ? cur.directPricePaise : fields.directPricePaise);
      if (fields.slug && (await uniqueRoomSlug(tx, hotelId, fields.slug, roomTypeId)) !== fields.slug) {
        throw new ApiError(409, 'slug_taken', 'Another room already uses this slug');
      }
      if (Object.keys(fields).length) await tx.update(roomTypes).set(fields).where(eq(roomTypes.id, roomTypeId));
      if (amenityCodes) await setRoomAmenities(tx, roomTypeId, amenityCodes);
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'room_type.update', entityType: 'room_type', entityId: roomTypeId, diff: body });
    const slugH = await hotelSlug(db, hotelId);
    if (slugH) c.get('revalidator').hotelChanged(slugH);
    const room = (await loadRooms(db, c.get('storage'), hotelId, { publicOnly: false })).find((x) => x.id === roomTypeId);
    return c.json(room ?? { id: roomTypeId, status: 'archived' });
  });

  // Archive (not hard delete): past stays and booking requests keep pointing at it.
  r.delete('/room-types/:roomTypeId', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const roomTypeId = c.req.param('roomTypeId')!;
    const res = await db
      .update(roomTypes)
      .set({ status: 'archived' })
      .where(and(eq(roomTypes.id, roomTypeId), eq(roomTypes.hotelId, hotelId), ne(roomTypes.status, 'archived')))
      .returning({ id: roomTypes.id });
    if (!res.length) throw notFound('Room type');
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'room_type.archive', entityType: 'room_type', entityId: roomTypeId });
    const slugH = await hotelSlug(db, hotelId);
    if (slugH) c.get('revalidator').hotelChanged(slugH);
    return c.body(null, 204);
  });

  return r;
}

