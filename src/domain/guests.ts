import { eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { guests } from '../db/schema.js';

/** One guest per phone number across all hotels. Fills in a name if we didn't have one. */
export async function upsertGuest(db: DbOrTx, phoneE164: string, name?: string | null) {
  const [g] = await db
    .insert(guests)
    .values({ phoneE164, name: name ?? null })
    .onConflictDoUpdate({ target: guests.phoneE164, set: { phoneE164 } })
    .returning();
  if (name && !g!.name) await db.update(guests).set({ name }).where(eq(guests.id, g!.id));
  return g!;
}
