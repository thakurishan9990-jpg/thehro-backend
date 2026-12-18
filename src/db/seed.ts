// Dev/demo seed. All data is fictional (mirrors the old Seedha "Deodar View" sample page).
// Idempotent: safe to run repeatedly.
import { eq } from 'drizzle-orm';
import { createDb } from './client.js';
import * as s from './schema.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const { db, sql } = createDb(url);

const AMENITIES: { code: string; label: string; icon: string; scope: 'hotel' | 'room' | 'both' }[] = [
  { code: 'wifi', label: 'Free Wi-Fi', icon: 'wifi', scope: 'both' },
  { code: 'parking', label: 'Free parking', icon: 'car', scope: 'hotel' },
  { code: 'breakfast', label: 'Breakfast available', icon: 'coffee', scope: 'hotel' },
  { code: 'mountain_view', label: 'Mountain view', icon: 'mountain', scope: 'room' },
  { code: 'hot_water', label: '24h hot water', icon: 'droplet', scope: 'both' },
  { code: 'heater', label: 'Room heater', icon: 'flame', scope: 'room' },
  { code: 'balcony', label: 'Private balcony', icon: 'door-open', scope: 'room' },
  { code: 'bonfire', label: 'Bonfire area', icon: 'campfire', scope: 'hotel' },
  { code: 'power_backup', label: 'Power backup', icon: 'battery', scope: 'hotel' },
  { code: 'tv', label: 'TV', icon: 'tv', scope: 'room' },
];

await db
  .insert(s.amenities)
  .values(AMENITIES)
  .onConflictDoUpdate({ target: s.amenities.code, set: { label: s.amenities.label } });
const amenityRows = await db.select().from(s.amenities);
const amenityId = (code: string) => {
  const row = amenityRows.find((a) => a.code === code);
  if (!row) throw new Error(`unknown amenity ${code}`);
  return row.id;
};

const [existing] = await db.select().from(s.hotels).where(eq(s.hotels.slug, 'deodar-view'));
const hotel =
  existing ??
  (
    await db
      .insert(s.hotels)
      .values({
        slug: 'deodar-view',
        name: 'Deodar View (Sample)',
        tagline: 'A quiet hillside stay among the deodars',
        description: 'Fictional sample property used for development and demos.',
        status: 'active',
        addressLine1: '12 Sample Road',
        locality: 'Upper Hills',
        city: 'Sampleton',
        state: 'Himachal Pradesh',
        postalCode: '000000',
        latitude: '31.104800',
        longitude: '77.173400',
        contactPhoneE164: '+910000000000',
        whatsappPhoneE164: '+910000000000',
        contactEmail: 'stay@example.com',
        upiVpa: 'deodarview@example',
        upiPayeeName: 'Deodar View (Sample)',
        checkInTime: '13:00',
        checkOutTime: '11:00',
        houseRules: ['Check-in from 1 PM, check-out by 11 AM', 'Valid photo ID required', 'Quiet hours after 10 PM', 'No smoking inside rooms'],
        policies: { cancellation: 'Free cancellation up to 48 hours before check-in.', pets: 'Pets allowed on request.' },
        directBookingPerks: [
          { title: 'Pay by UPI', body: 'No card fees, pay directly to the hotel.', icon: 'qr' },
          { title: 'Returning-guest perk', body: 'Use your reward code on your next direct stay.', icon: 'gift' },
          { title: 'Talk to us on WhatsApp', body: 'Real people, quick replies.', icon: 'message' },
        ],
      })
      .returning()
  )[0]!;

const rooms = [
  { slug: 'deluxe-valley', name: 'Deluxe Valley Room', basePricePaise: 350000, directPricePaise: 315000, maxAdults: 2, bedType: 'Queen', sizeSqft: 220, inventoryCount: 4, sortOrder: 1, amenities: ['wifi', 'mountain_view', 'heater', 'hot_water', 'tv'] },
  { slug: 'family-suite', name: 'Family Suite', basePricePaise: 550000, directPricePaise: 495000, maxAdults: 4, maxChildren: 2, bedType: '2 × Queen', sizeSqft: 380, inventoryCount: 2, sortOrder: 2, amenities: ['wifi', 'mountain_view', 'heater', 'hot_water', 'balcony', 'tv'] },
];
for (const { amenities: codes, ...room } of rooms) {
  const [rt] = await db
    .insert(s.roomTypes)
    .values({ ...room, hotelId: hotel.id })
    .onConflictDoUpdate({ target: [s.roomTypes.hotelId, s.roomTypes.slug], set: { name: room.name } })
    .returning();
  await db
    .insert(s.roomTypeAmenities)
    .values(codes.map((c, i) => ({ roomTypeId: rt!.id, amenityId: amenityId(c), sortOrder: i })))
    .onConflictDoNothing();
}

await db
  .insert(s.hotelAmenities)
  .values(['wifi', 'parking', 'breakfast', 'bonfire', 'power_backup'].map((c, i) => ({ hotelId: hotel.id, amenityId: amenityId(c), sortOrder: i })))
  .onConflictDoNothing();

const [offer] = await db.select().from(s.offers).where(eq(s.offers.hotelId, hotel.id));
if (!offer) {
  await db.insert(s.offers).values({
    hotelId: hotel.id,
    title: 'Free breakfast on your next direct stay',
    kind: 'freebie',
    validForDays: 180,
    terms: 'Valid on direct bookings only. One use per guest.',
  });
}

const [tmpl] = await db.select().from(s.whatsappTemplates).where(eq(s.whatsappTemplates.purpose, 'review_reward'));
if (!tmpl) {
  await db.insert(s.whatsappTemplates).values({
    hotelId: null,
    purpose: 'review_reward',
    body: 'Thank you for staying at {{hotel_name}}! Your reward: {{offer}}. Use code {{code}} when you book direct: {{link}}. Reply STOP to opt out.',
    variables: ['hotel_name', 'offer', 'code', 'link'],
  });
}

console.log(`seeded hotel ${hotel.slug} (${hotel.id})`);
await sql.end();
