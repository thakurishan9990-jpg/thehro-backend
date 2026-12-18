import type { Db } from '../db/client.js';
import { auditLog } from '../db/schema.js';

export async function audit(
  db: Db,
  entry: { hotelId?: string | null; actorUserId?: string | null; action: string; entityType?: string; entityId?: string; diff?: unknown },
) {
  await db.insert(auditLog).values({
    hotelId: entry.hotelId ?? null,
    actorUserId: entry.actorUserId ?? null,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    diff: entry.diff ?? null,
  });
}
