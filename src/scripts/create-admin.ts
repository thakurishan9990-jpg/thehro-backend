// Creates (or promotes) a platform admin. Usage:
//   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='...' npm run admin:create
// Optionally make them owner of a hotel: ADMIN_HOTEL_SLUG=deodar-view
import { eq } from 'drizzle-orm';
import { hashPassword, MIN_PASSWORD_LENGTH } from '../auth/password.js';
import { createDb } from '../db/client.js';
import { hotelMembers, hotels, users } from '../db/schema.js';

const { DATABASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME, ADMIN_HOTEL_SLUG } = process.env;
if (!DATABASE_URL || !ADMIN_EMAIL || !ADMIN_PASSWORD) throw new Error('DATABASE_URL, ADMIN_EMAIL and ADMIN_PASSWORD are required');
if (ADMIN_PASSWORD.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);

const { db, sql } = createDb(DATABASE_URL);
const email = ADMIN_EMAIL.trim().toLowerCase();
const [user] = await db
  .insert(users)
  .values({ email, passwordHash: await hashPassword(ADMIN_PASSWORD), fullName: ADMIN_NAME ?? null, isPlatformAdmin: true })
  .onConflictDoUpdate({ target: users.email, set: { isPlatformAdmin: true, passwordHash: await hashPassword(ADMIN_PASSWORD) } })
  .returning({ id: users.id });
if (ADMIN_HOTEL_SLUG) {
  const [hotel] = await db.select({ id: hotels.id }).from(hotels).where(eq(hotels.slug, ADMIN_HOTEL_SLUG));
  if (!hotel) throw new Error(`No hotel with slug ${ADMIN_HOTEL_SLUG}`);
  await db.insert(hotelMembers).values({ hotelId: hotel.id, userId: user!.id, role: 'owner' }).onConflictDoNothing();
}
console.log(`platform admin ready: ${email}`);
await sql.end();
