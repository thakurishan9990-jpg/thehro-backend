import { and, asc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { assertPublicUrl } from '../../domain/events/source.js';
import type { AppEnv } from '../../app.js';
import { requireAuth, requireHotelRole } from '../../auth/session.js';
import type { DbOrTx } from '../../db/client.js';
import { amenities, hotelAmenities, hotelMembers, hotels } from '../../db/schema.js';
import { audit } from '../../lib/audit.js';
import { ApiError, forbidden, notFound } from '../../lib/errors.js';
import { optText, PhoneE164, Slug, TimeHHMM, UpiVpa } from '../../lib/validation.js';

const Perk = z.object({ title: z.string().trim().min(1).max(80), body: z.string().trim().max(300).optional(), icon: z.string().max(40).optional() });

export const HotelFields = z.object({
  name: z.string().trim().min(2).max(120),
  tagline: optText(160),
  description: optText(5000),
  addressLine1: optText(200),
  addressLine2: optText(200),
  locality: optText(120),
  city: optText(120),
  state: optText(120),
  postalCode: optText(12),
  countryCode: z.string().length(2).toUpperCase().optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  timezone: z
    .string()
    .max(64)
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: tz });
        return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz);
      } catch {
        return false;
      }
    }, 'Unknown timezone, e.g. Asia/Kolkata')
    .optional(),
  contactPhoneE164: PhoneE164.nullable().optional(),
  whatsappPhoneE164: PhoneE164.nullable().optional(),
  contactEmail: z.string().trim().toLowerCase().email().nullable().optional(),
  upiVpa: UpiVpa.nullable().optional(),
  upiPayeeName: optText(120),
  checkInTime: TimeHHMM.nullable().optional(),
  checkOutTime: TimeHHMM.nullable().optional(),
  houseRules: z.array(z.string().trim().min(1).max(300)).max(40).optional(),
  policies: z.record(z.string().max(60), z.string().max(2000)).optional(),
  directBookingPerks: z.array(Perk).max(12).optional(),
  mapUrl: z.string().url().nullable().optional(),
  seoTitle: optText(120),
  seoDescription: optText(300),
  // Public pages listing local events; read by the AI events job.
  eventSourceUrls: z
    .array(
      z
        .string()
        .trim()
        .max(1000)
        .refine((u) => {
          try {
            assertPublicUrl(u);
            return true;
          } catch {
            return false;
          }
        }, 'Must be a public http(s) page address'),
    )
    .max(10)
    .optional(),
  eventRadiusKm: z.number().int().min(1).max(300).optional(),
});

const CreateHotel = HotelFields.extend({ slug: Slug, ownerUserId: z.string().uuid().optional() });
const PatchHotel = HotelFields.partial().extend({
  slug: Slug.optional(),
  status: z.enum(['draft', 'active', 'archived']).optional(),
});

/** numeric columns come back as strings from Postgres; the API speaks numbers. */
function toDbHotel<T extends { latitude?: number | null; longitude?: number | null }>(v: T) {
  const { latitude, longitude, ...rest } = v;
  return {
    ...rest,
    ...(latitude !== undefined ? { latitude: latitude === null ? null : latitude.toFixed(6) } : {}),
    ...(longitude !== undefined ? { longitude: longitude === null ? null : longitude.toFixed(6) } : {}),
  };
}

export function serializeHotel(h: typeof hotels.$inferSelect) {
  return {
    ...h,
    latitude: h.latitude === null ? null : Number(h.latitude),
    longitude: h.longitude === null ? null : Number(h.longitude),
    checkInTime: h.checkInTime?.slice(0, 5) ?? null,
    checkOutTime: h.checkOutTime?.slice(0, 5) ?? null,
  };
}

export async function hotelAmenityList(db: DbOrTx, hotelId: string) {
  return db
    .select({ code: amenities.code, label: amenities.label, icon: amenities.icon, note: hotelAmenities.note })
    .from(hotelAmenities)
    .innerJoin(amenities, eq(amenities.id, hotelAmenities.amenityId))
    .where(eq(hotelAmenities.hotelId, hotelId))
    .orderBy(asc(hotelAmenities.sortOrder));
}

/** Resolve amenity codes to ids, rejecting unknown codes with a clear message. */
export async function resolveAmenityCodes(db: DbOrTx, codes: string[], scope: 'hotel' | 'room') {
  if (!codes.length) return [];
  const rows = await db.select().from(amenities).where(inArray(amenities.code, codes));
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const bad = codes.filter((c) => !byCode.has(c) || (byCode.get(c)!.scope !== 'both' && byCode.get(c)!.scope !== scope));
  if (bad.length) throw new ApiError(422, 'unknown_amenity', `Unknown or not allowed for ${scope}: ${bad.join(', ')}`);
  return codes.map((c) => byCode.get(c)!.id);
}

async function assertSlugFree(db: DbOrTx, slug: string, exceptId?: string) {
  const [row] = await db.select({ id: hotels.id }).from(hotels).where(eq(hotels.slug, slug));
  if (row && row.id !== exceptId) throw new ApiError(409, 'slug_taken', `The address /h/${slug} is already used`);
}

/** Mounted at /admin */
export function hotelAdminRoutes() {
  const r = new Hono<AppEnv>();

  r.get('/amenities', requireAuth, async (c) => {
    const rows = await c.get('db').select({ code: amenities.code, label: amenities.label, icon: amenities.icon, scope: amenities.scope }).from(amenities).orderBy(asc(amenities.label));
    return c.json({ items: rows });
  });

  r.get('/hotels', requireAuth, async (c) => {
    const user = c.get('user')!;
    const db = c.get('db');
    const cols = { id: hotels.id, slug: hotels.slug, name: hotels.name, status: hotels.status, city: hotels.city, updatedAt: hotels.updatedAt };
    const items = user.isPlatformAdmin
      ? (await db.select(cols).from(hotels).orderBy(asc(hotels.name))).map((h) => ({ ...h, role: 'owner' as const }))
      : await db
          .select({ ...cols, role: hotelMembers.role })
          .from(hotelMembers)
          .innerJoin(hotels, eq(hotels.id, hotelMembers.hotelId))
          .where(eq(hotelMembers.userId, user.id))
          .orderBy(asc(hotels.name));
    return c.json({ items });
  });

  // New properties are onboarded by the Thehro team (platform admin), optionally assigning an existing user as owner.
  r.post('/hotels', requireAuth, async (c) => {
    const user = c.get('user')!;
    if (!user.isPlatformAdmin) throw forbidden('Only the Thehro team can add new hotels');
    const body = CreateHotel.parse(await c.req.json());
    const db = c.get('db');
    await assertSlugFree(db, body.slug);
    const { ownerUserId, ...fields } = body;
    const hotel = await db.transaction(async (tx) => {
      const [h] = await tx.insert(hotels).values(toDbHotel(fields)).returning();
      if (ownerUserId) await tx.insert(hotelMembers).values({ hotelId: h!.id, userId: ownerUserId, role: 'owner' });
      return h!;
    });
    await audit(db, { hotelId: hotel.id, actorUserId: user.id, action: 'hotel.create', entityType: 'hotel', entityId: hotel.id, diff: body });
    return c.json(serializeHotel(hotel), 201);
  });

  r.get('/hotels/:hotelId', requireHotelRole('staff'), async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const [h] = await db.select().from(hotels).where(eq(hotels.id, hotelId));
    if (!h) throw notFound('Hotel');
    return c.json({ ...serializeHotel(h), amenities: await hotelAmenityList(db, hotelId), yourRole: c.get('hotelRole') });
  });

  r.patch('/hotels/:hotelId', requireHotelRole('owner'), async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const body = PatchHotel.parse(await c.req.json());
    if (body.status === 'archived' && !c.get('user')!.isPlatformAdmin) throw forbidden('Ask the Thehro team to archive a hotel');
    if (body.slug) await assertSlugFree(db, body.slug, hotelId);
    const [before] = await db.select({ slug: hotels.slug }).from(hotels).where(eq(hotels.id, hotelId));
    if (!before) throw notFound('Hotel');
    if (!Object.keys(body).length) throw new ApiError(422, 'validation_failed', 'Nothing to update');
    const [h] = await db.update(hotels).set(toDbHotel(body)).where(eq(hotels.id, hotelId)).returning();
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'hotel.update', entityType: 'hotel', entityId: hotelId, diff: body });
    c.get('revalidator').hotelChanged(h!.slug);
    if (body.slug && body.slug !== before.slug) c.get('revalidator').hotelChanged(before.slug);
    return c.json(serializeHotel(h!));
  });

  r.put('/hotels/:hotelId/amenities', requireHotelRole('owner'), async (c) => {
    const db = c.get('db');
    const hotelId = c.req.param('hotelId')!;
    const { items } = z
      .object({ items: z.array(z.object({ code: z.string(), note: optText(120) })).max(60) })
      .parse(await c.req.json());
    const codes = items.map((i) => i.code);
    if (new Set(codes).size !== codes.length) throw new ApiError(422, 'validation_failed', 'Duplicate amenity');
    await db.transaction(async (tx) => {
      const ids = await resolveAmenityCodes(tx, codes, 'hotel');
      await tx.delete(hotelAmenities).where(eq(hotelAmenities.hotelId, hotelId));
      if (ids.length) {
        await tx.insert(hotelAmenities).values(ids.map((amenityId, i) => ({ hotelId, amenityId, note: items[i]!.note ?? null, sortOrder: i })));
      }
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'hotel.amenities', entityType: 'hotel', entityId: hotelId, diff: { codes } });
    const [h] = await db.select({ slug: hotels.slug }).from(hotels).where(and(eq(hotels.id, hotelId)));
    if (h) c.get('revalidator').hotelChanged(h.slug);
    return c.json({ items: await hotelAmenityList(db, hotelId) });
  });

  return r;
}
