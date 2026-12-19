import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../app.js';
import { requireHotelRole } from '../../auth/session.js';
import type { DbOrTx } from '../../db/client.js';
import { media, roomTypes } from '../../db/schema.js';
import { audit } from '../../lib/audit.js';
import { ApiError, notFound } from '../../lib/errors.js';
import { optText } from '../../lib/validation.js';
import { hotelSlug, serializeMedia } from './rooms.js';

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif' };
const MAX_PHOTOS_PER_GROUP = 60;

const groupWhere = (hotelId: string, roomTypeId: string | null) =>
  and(eq(media.hotelId, hotelId), roomTypeId ? eq(media.roomTypeId, roomTypeId) : isNull(media.roomTypeId));

async function assertRoomInHotel(db: DbOrTx, hotelId: string, roomTypeId: string | null | undefined) {
  if (!roomTypeId) return;
  const [r] = await db.select({ id: roomTypes.id }).from(roomTypes).where(and(eq(roomTypes.id, roomTypeId), eq(roomTypes.hotelId, hotelId)));
  if (!r) throw notFound('Room type');
}

/**
 * Upload flow (keeps big files off our API):
 *   1. POST /media/upload-url   → { uploadUrl, storageKey }
 *   2. browser PUTs the file to uploadUrl
 *   3. POST /media { storageKey, ... } registers it
 * Mounted at /admin/hotels/:hotelId
 */
export function mediaRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  r.get('/media', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const rows = await c.get('db').select().from(media).where(eq(media.hotelId, hotelId)).orderBy(asc(media.sortOrder), asc(media.createdAt));
    return c.json({ items: rows.map((m) => serializeMedia(m, c.get('storage'))) });
  });

  r.post('/media/upload-url', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const body = z
      .object({ contentType: z.enum(Object.keys(EXT) as [string, ...string[]]), roomTypeId: z.string().uuid().nullable().optional() })
      .parse(await c.req.json());
    await assertRoomInHotel(c.get('db'), hotelId, body.roomTypeId);
    const storageKey = `hotels/${hotelId}/${body.roomTypeId ?? 'gallery'}/${randomUUID()}.${EXT[body.contentType]}`;
    const signed = await c.get('storage').createUploadUrl(storageKey);
    return c.json({ ...signed, storageKey, contentType: body.contentType });
  });

  r.post('/media', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const body = z
      .object({
        storageKey: z.string().max(300),
        roomTypeId: z.string().uuid().nullable().optional(),
        altText: optText(200),
        caption: optText(300),
        width: z.number().int().positive().max(20000).nullable().optional(),
        height: z.number().int().positive().max(20000).nullable().optional(),
      })
      .parse(await c.req.json());
    const roomTypeId = body.roomTypeId ?? null;
    // Only accept keys we issued for this hotel + group, so one hotel can't register another's files.
    const prefix = `hotels/${hotelId}/${roomTypeId ?? 'gallery'}/`;
    if (!body.storageKey.startsWith(prefix) || body.storageKey.includes('..')) {
      throw new ApiError(422, 'validation_failed', 'storageKey does not belong to this hotel/room');
    }
    const row = await db.transaction(async (tx) => {
      await assertRoomInHotel(tx, hotelId, roomTypeId);
      const existing = await tx.select({ id: media.id }).from(media).where(groupWhere(hotelId, roomTypeId));
      if (existing.length >= MAX_PHOTOS_PER_GROUP) throw new ApiError(422, 'too_many_photos', `At most ${MAX_PHOTOS_PER_GROUP} photos here`);
      const [m] = await tx
        .insert(media)
        .values({ ...body, roomTypeId, hotelId, sortOrder: existing.length, isCover: existing.length === 0 })
        .returning();
      return m!;
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'media.add', entityType: 'media', entityId: row.id });
    const slug = await hotelSlug(db, hotelId);
    if (slug) c.get('revalidator').hotelChanged(slug);
    return c.json(serializeMedia(row, c.get('storage')), 201);
  });

  // Reorder one group (the hotel gallery, or one room's photos). First id becomes the cover.
  r.put('/media/order', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const { ids, roomTypeId } = z
      .object({ ids: z.array(z.string().uuid()).min(1).max(MAX_PHOTOS_PER_GROUP), roomTypeId: z.string().uuid().nullable().optional() })
      .parse(await c.req.json());
    await db.transaction(async (tx) => {
      const group = await tx.select({ id: media.id }).from(media).where(groupWhere(hotelId, roomTypeId ?? null));
      const groupIds = new Set(group.map((g) => g.id));
      if (ids.length !== group.length || new Set(ids).size !== ids.length || !ids.every((id) => groupIds.has(id))) {
        throw new ApiError(422, 'validation_failed', 'ids must list every photo in this group exactly once');
      }
      for (const [i, id] of ids.entries()) await tx.update(media).set({ sortOrder: i, isCover: i === 0 }).where(eq(media.id, id));
    });
    const slug = await hotelSlug(db, hotelId);
    if (slug) c.get('revalidator').hotelChanged(slug);
    const rows = await db.select().from(media).where(groupWhere(hotelId, roomTypeId ?? null)).orderBy(asc(media.sortOrder));
    return c.json({ items: rows.map((m) => serializeMedia(m, c.get('storage'))) });
  });

  r.patch('/media/:mediaId', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const body = z.object({ altText: optText(200), caption: optText(300), isCover: z.literal(true).optional() }).parse(await c.req.json());
    const row = await db.transaction(async (tx) => {
      const [m] = await tx.select().from(media).where(and(eq(media.id, c.req.param('mediaId')), eq(media.hotelId, hotelId)));
      if (!m) throw notFound('Photo');
      if (body.isCover) await tx.update(media).set({ isCover: false }).where(groupWhere(hotelId, m.roomTypeId));
      const [u] = await tx.update(media).set(body).where(eq(media.id, m.id)).returning();
      return u!;
    });
    const slug = await hotelSlug(db, hotelId);
    if (slug) c.get('revalidator').hotelChanged(slug);
    return c.json(serializeMedia(row, c.get('storage')));
  });

  r.delete('/media/:mediaId', owner, async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const [m] = await db.delete(media).where(and(eq(media.id, c.req.param('mediaId')), eq(media.hotelId, hotelId))).returning();
    if (!m) throw notFound('Photo');
    // If the cover went, promote the next photo.
    if (m.isCover) {
      const [next] = await db.select({ id: media.id }).from(media).where(groupWhere(hotelId, m.roomTypeId)).orderBy(asc(media.sortOrder)).limit(1);
      if (next) await db.update(media).set({ isCover: true }).where(eq(media.id, next.id));
    }
    try {
      await c.get('storage').remove([m.storageKey]);
    } catch (err) {
      console.warn(`[media] could not delete ${m.storageKey} from storage: ${err}`); // row is gone; file is orphaned, not public-listed
    }
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'media.delete', entityType: 'media', entityId: m.id });
    const slug = await hotelSlug(db, hotelId);
    if (slug) c.get('revalidator').hotelChanged(slug);
    return c.body(null, 204);
  });

  return r;
}
