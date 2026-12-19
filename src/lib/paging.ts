import { z } from 'zod';
import { ApiError } from './errors.js';

/** Keyset pagination over (created_at desc, id desc). Cursor is opaque base64url JSON. */
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(200).optional(),
});

export function decodeCursor(cursor?: string): { t: Date; id: string } | null {
  if (!cursor) return null;
  try {
    const { t, id } = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { t: string; id: string };
    const d = new Date(t);
    if (Number.isNaN(d.getTime()) || !/^[0-9a-f-]{36}$/.test(id)) throw new Error();
    return { t: d, id };
  } catch {
    throw new ApiError(422, 'validation_failed', 'Invalid cursor');
  }
}

/** Fetch limit+1 rows, then call this to split into a page + next cursor. */
export function page<T extends { id: string; createdAt: Date }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  const nextCursor =
    rows.length > limit && last ? Buffer.from(JSON.stringify({ t: last.createdAt.toISOString(), id: last.id })).toString('base64url') : null;
  return { items, nextCursor };
}
