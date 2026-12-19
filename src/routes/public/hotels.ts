import { and, asc, avg, count, desc, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppEnv } from '../../app.js';
import { hotels, media, offers, reviews } from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import { Slug } from '../../lib/validation.js';
import { hotelAmenityList } from '../admin/hotels.js';
import { loadRooms, serializeMedia } from '../admin/rooms.js';

/** Mounted at /public */
export function publicHotelRoutes() {
  const r = new Hono<AppEnv>();

  // Everything the guest-facing hotel page needs, in one call.
  r.get('/hotels/:slug', async (c) => {
    const parsed = Slug.safeParse(c.req.param('slug'));
    if (!parsed.success) throw notFound('Hotel');
    const db = c.get('db');
    const storage = c.get('storage');
    const [h] = await db.select().from(hotels).where(and(eq(hotels.slug, parsed.data), eq(hotels.status, 'active')));
    if (!h) throw notFound('Hotel');

    const now = new Date();
    const [gallery, rooms, amenityList, [rating], [offer]] = await Promise.all([
      db.select().from(media).where(and(eq(media.hotelId, h.id), isNull(media.roomTypeId))).orderBy(asc(media.sortOrder)),
      loadRooms(db, storage, h.id, { publicOnly: true }),
      hotelAmenityList(db, h.id),
      db
        .select({ count: count(), average: avg(reviews.ratingOverall) })
        .from(reviews)
        .where(and(eq(reviews.hotelId, h.id), eq(reviews.moderationStatus, 'approved'), eq(reviews.verificationStatus, 'verified'))),
      db
        .select({ title: offers.title, description: offers.description, terms: offers.terms, kind: offers.kind, value: offers.value, minNights: offers.minNights })
        .from(offers)
        .where(
          and(
            eq(offers.hotelId, h.id),
            eq(offers.isActive, true),
            or(isNull(offers.startsAt), lte(offers.startsAt, now)),
            or(isNull(offers.endsAt), gte(offers.endsAt, now)),
          ),
        )
        .orderBy(desc(offers.createdAt))
        .limit(1),
    ]);

    // Short CDN cache; admin edits also trigger on-demand revalidation on the Next.js side.
    c.header('cache-control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    return c.json({
      slug: h.slug,
      name: h.name,
      tagline: h.tagline,
      description: h.description,
      address: {
        line1: h.addressLine1,
        line2: h.addressLine2,
        locality: h.locality,
        city: h.city,
        state: h.state,
        postalCode: h.postalCode,
        countryCode: h.countryCode,
        latitude: h.latitude === null ? null : Number(h.latitude),
        longitude: h.longitude === null ? null : Number(h.longitude),
        mapUrl: h.mapUrl,
      },
      contact: { phone: h.contactPhoneE164, whatsapp: h.whatsappPhoneE164, email: h.contactEmail },
      payment: { upiVpa: h.upiVpa, upiPayeeName: h.upiPayeeName, currency: h.currency },
      checkInTime: h.checkInTime?.slice(0, 5) ?? null,
      checkOutTime: h.checkOutTime?.slice(0, 5) ?? null,
      houseRules: h.houseRules,
      policies: h.policies,
      directBookingPerks: h.directBookingPerks,
      amenities: amenityList.map(({ code, label, icon, note }) => ({ code, label, icon, note })),
      gallery: gallery.map((m) => serializeMedia(m, storage)),
      rooms,
      rating: { count: rating?.count ?? 0, average: rating?.average ? Math.round(Number(rating.average) * 10) / 10 : null },
      activeOffer: offer ?? null,
      seo: { title: h.seoTitle ?? h.name, description: h.seoDescription ?? h.tagline },
    });
  });

  return r;
}


