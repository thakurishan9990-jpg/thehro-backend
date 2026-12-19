import { and, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../app.js';
import { requireHotelRole } from '../../auth/session.js';
import { qrCards, stays } from '../../db/schema.js';
import { audit } from '../../lib/audit.js';
import { randomCode } from '../../lib/codes.js';
import { ApiError, notFound } from '../../lib/errors.js';
import { decodeCursor, page, PageQuery } from '../../lib/paging.js';

export const cardUrl = (frontendBase: string, code: string) => `${frontendBase.replace(/\/$/, '')}/c/${code}`;

/** Mounted at /admin/hotels/:hotelId */
export function qrCardRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  // Generate a print batch. Each card gets its own unguessable code → one review per card.
  r.post('/qr-cards/batches', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const body = z
      .object({ count: z.number().int().min(1).max(2000), label: z.string().trim().min(1).max(60).regex(/^[\w .-]+$/) })
      .parse(await c.req.json());
    const [dup] = await db.select({ id: qrCards.id }).from(qrCards).where(and(eq(qrCards.hotelId, hotelId), eq(qrCards.batchLabel, body.label))).limit(1);
    if (dup) throw new ApiError(409, 'batch_exists', 'A batch with this label already exists');
    const codes = new Set<string>();
    while (codes.size < body.count) codes.add(randomCode(8));
    const rows = await db
      .insert(qrCards)
      .values([...codes].map((code) => ({ hotelId, code, batchLabel: body.label })))
      .onConflictDoNothing() // astronomically unlikely global clash; just yields fewer cards
      .returning({ id: qrCards.id });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'qr_cards.batch', diff: { label: body.label, count: rows.length } });
    return c.json({ label: body.label, created: rows.length }, 201);
  });

  r.get('/qr-cards', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const q = PageQuery.extend({ batch: z.string().optional(), status: z.enum(['unassigned', 'issued', 'used', 'void']).optional() }).parse(c.req.query());
    const cur = decodeCursor(q.cursor);
    const rows = await c
      .get('db')
      .select()
      .from(qrCards)
      .where(
        and(
          eq(qrCards.hotelId, hotelId),
          q.batch ? eq(qrCards.batchLabel, q.batch) : undefined,
          q.status ? eq(qrCards.status, q.status) : undefined,
          cur ? sql`(${qrCards.createdAt}, ${qrCards.id}) < (${cur.t}, ${cur.id})` : undefined,
        ),
      )
      .orderBy(desc(qrCards.createdAt), desc(qrCards.id))
      .limit(q.limit + 1);
    const p = page(rows, q.limit);
    const base = c.get('config').FRONTEND_BASE_URL;
    return c.json({ ...p, items: p.items.map((x) => ({ ...x, url: cardUrl(base, x.code) })) });
  });

  r.get('/qr-cards/batches', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const rows = await c
      .get('db')
      .select({
        label: qrCards.batchLabel,
        total: sql<number>`count(*)::int`,
        used: sql<number>`count(*) filter (where ${qrCards.status} = 'used')::int`,
        scanned: sql<number>`count(*) filter (where ${qrCards.scanCount} > 0)::int`,
        createdAt: sql<Date>`min(${qrCards.createdAt})`,
      })
      .from(qrCards)
      .where(eq(qrCards.hotelId, hotelId))
      .groupBy(qrCards.batchLabel)
      .orderBy(sql`min(${qrCards.createdAt}) desc`);
    return c.json({ items: rows });
  });

  // CSV for the print shop: one row per card with the URL to encode in the QR.
  r.get('/qr-cards/batches/:label/export', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const rows = await c
      .get('db')
      .select({ code: qrCards.code })
      .from(qrCards)
      .where(and(eq(qrCards.hotelId, hotelId), eq(qrCards.batchLabel, c.req.param('label'))))
      .orderBy(qrCards.code);
    if (!rows.length) throw notFound('Batch');
    const base = c.get('config').FRONTEND_BASE_URL;
    const csv = ['code,url', ...rows.map((r) => `${r.code},${cardUrl(base, r.code)}`)].join('\n') + '\n';
    c.header('content-type', 'text/csv; charset=utf-8');
    c.header('content-disposition', `attachment; filename="qr-cards-${c.req.param('label').replace(/[^\w.-]/g, '_')}.csv"`);
    return c.body(csv);
  });

  // At checkout: link a card to the stay (marks it issued), or void a lost card.
  r.patch('/qr-cards/:cardId', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const body = z.object({ stayId: z.string().uuid().nullable().optional(), status: z.enum(['issued', 'void']).optional() }).parse(await c.req.json());
    const [card] = await db.select().from(qrCards).where(and(eq(qrCards.id, c.req.param('cardId')), eq(qrCards.hotelId, hotelId)));
    if (!card) throw notFound('Card');
    if (card.status === 'used') throw new ApiError(409, 'card_used', 'This card already has a review');
    if (body.stayId) {
      const [s] = await db.select({ id: stays.id }).from(stays).where(and(eq(stays.id, body.stayId), eq(stays.hotelId, hotelId)));
      if (!s) throw notFound('Stay');
    }
    const status = body.status ?? (body.stayId ? 'issued' : card.status);
    const [u] = await db
      .update(qrCards)
      .set({ stayId: body.stayId === undefined ? card.stayId : body.stayId, status, issuedAt: status === 'issued' ? (card.issuedAt ?? new Date()) : card.issuedAt })
      .where(eq(qrCards.id, card.id))
      .returning();
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'qr_card.update', entityType: 'qr_card', entityId: card.id, diff: body });
    return c.json(u);
  });

  return r;
}
