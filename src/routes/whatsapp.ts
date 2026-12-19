import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, asc, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { requireAuth, requireHotelRole } from '../auth/session.js';
import { hotels, users, whatsappMessageEvents, whatsappMessages, whatsappOptOuts, whatsappTemplates } from '../db/schema.js';
import { claimRewardByWhatsapp, parseClaim, rewardVerifiedReview } from '../domain/review-reward.js';
import { applyWebhook, renderTemplate, resolveTemplate, sendTemplateMessage } from '../domain/whatsapp/send.js';
import { audit } from '../lib/audit.js';
import { ApiError, forbidden, notFound } from '../lib/errors.js';
import { decodeCursor, page, PageQuery } from '../lib/paging.js';
import { PhoneE164 } from '../lib/validation.js';

const PURPOSES = ['review_reward', 'events_digest', 'booking_followup'] as const;
const SAMPLE_VARS: Record<string, string> = {
  hotel_name: 'Deodar View',
  guest_name: 'Asha',
  offer: 'Free breakfast on your next direct stay',
  code: 'DEOD-7K4P-Q2',
  link: 'https://example.com/r/ABC1234',
  expiry: '18 Jun 2027',
  events: 'Winter Carnival (Sat), Pine Trail Walk (Sun)',
};
const varsIn = (body: string) => [...new Set([...body.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!))];

/** Mounted at /admin/hotels/:hotelId */
export function adminWhatsappRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requireHotelRole('staff');
  const owner = requireHotelRole('owner');

  // Hotel's own templates + platform defaults they inherit.
  r.get('/whatsapp/templates', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const rows = await c
      .get('db')
      .select()
      .from(whatsappTemplates)
      .where(and(or(eq(whatsappTemplates.hotelId, hotelId), isNull(whatsappTemplates.hotelId)), eq(whatsappTemplates.isActive, true)))
      .orderBy(asc(whatsappTemplates.purpose), desc(whatsappTemplates.version));
    const inUse = await Promise.all(PURPOSES.map(async (p) => [p, (await resolveTemplate(c.get('db'), hotelId, p, { approvedOnly: true }))?.id ?? null] as const));
    return c.json({ items: rows.map((t) => ({ ...t, isPlatformDefault: t.hotelId === null })), inUse: Object.fromEntries(inUse) });
  });

  /**
   * Hotel writes its own wording. Meta must approve the exact text before it can be sent, so a new
   * or edited template starts as 'draft' and the platform default keeps being used until the Thehro
   * team registers it with the provider and marks it approved.
   */
  r.post('/whatsapp/templates', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const b = z.object({ purpose: z.enum(PURPOSES), body: z.string().trim().min(10).max(1024), language: z.string().max(10).default('en') }).parse(await c.req.json());
    if (b.purpose === 'review_reward' && !/\{\{\s*code\s*\}\}/.test(b.body)) throw new ApiError(422, 'validation_failed', 'The reward message must include {{code}}');
    if (!/STOP/i.test(b.body)) throw new ApiError(422, 'validation_failed', 'Message must tell guests they can reply STOP to opt out');
    const [prev] = await db
      .select({ v: sql<number>`coalesce(max(${whatsappTemplates.version}), 0)::int` })
      .from(whatsappTemplates)
      .where(and(eq(whatsappTemplates.hotelId, hotelId), eq(whatsappTemplates.purpose, b.purpose)));
    const [t] = await db
      .insert(whatsappTemplates)
      .values({ hotelId, purpose: b.purpose, body: b.body, language: b.language, variables: varsIn(b.body), version: (prev?.v ?? 0) + 1, approvalStatus: 'draft' })
      .returning();
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'whatsapp_template.create', entityType: 'whatsapp_template', entityId: t!.id });
    return c.json(t, 201);
  });

  // Owners edit wording (draft only); platform admins record Meta approval + provider template name.
  r.patch('/whatsapp/templates/:id', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const isAdmin = c.get('user')!.isPlatformAdmin;
    const b = z
      .object({
        body: z.string().trim().min(10).max(1024).optional(),
        isActive: z.boolean().optional(),
        approvalStatus: z.enum(['draft', 'submitted', 'approved', 'rejected']).optional(),
        providerTemplateName: z.string().trim().max(100).nullable().optional(),
      })
      .parse(await c.req.json());
    const [t] = await db.select().from(whatsappTemplates).where(eq(whatsappTemplates.id, c.req.param('id')));
    if (!t || (t.hotelId !== hotelId && !(t.hotelId === null && isAdmin))) throw notFound('Template');
    if ((b.approvalStatus || b.providerTemplateName !== undefined) && !isAdmin) throw forbidden('Approval is recorded by the Thehro team after Meta approves the template');
    if (b.body && t.approvalStatus !== 'draft' && t.approvalStatus !== 'rejected') {
      throw new ApiError(409, 'template_locked', 'Approved/submitted text cannot change — create a new version instead');
    }
    const [u] = await db
      .update(whatsappTemplates)
      .set({ ...b, ...(b.body ? { variables: varsIn(b.body) } : {}) })
      .where(eq(whatsappTemplates.id, t.id))
      .returning();
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'whatsapp_template.update', entityType: 'whatsapp_template', entityId: t.id, diff: b });
    return c.json(u);
  });

  r.post('/whatsapp/templates/:id/preview', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const [t] = await db.select().from(whatsappTemplates).where(eq(whatsappTemplates.id, c.req.param('id')));
    if (!t || (t.hotelId !== null && t.hotelId !== hotelId)) throw notFound('Template');
    const [h] = await db.select({ name: hotels.name }).from(hotels).where(eq(hotels.id, hotelId));
    return c.json({ text: renderTemplate(t.body, { ...SAMPLE_VARS, hotel_name: h?.name ?? SAMPLE_VARS.hotel_name! }) });
  });

  // Sends the template with sample values to the owner's own phone (needs it in their profile).
  r.post('/whatsapp/templates/:id/test', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const [t] = await db.select().from(whatsappTemplates).where(eq(whatsappTemplates.id, c.req.param('id')));
    if (!t || (t.hotelId !== null && t.hotelId !== hotelId)) throw notFound('Template');
    const [me] = await db.select({ phone: users.phoneE164 }).from(users).where(eq(users.id, c.get('user')!.id));
    const phone = z.object({ phone: PhoneE164.optional() }).parse(await c.req.json().catch(() => ({}))).phone ?? me?.phone;
    if (!phone) throw new ApiError(422, 'validation_failed', 'Add your phone number to send yourself a test');
    const m = await sendTemplateMessage({ db, provider: c.get('whatsapp') }, { hotelId, phone, purpose: t.purpose, vars: SAMPLE_VARS, skipConsentCheck: true, template: t });
    return c.json(m);
  });

  r.get('/whatsapp/messages', staff, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const q = PageQuery.extend({ status: z.enum(whatsappMessages.status.enumValues).optional(), phone: z.string().optional() }).parse(c.req.query());
    const cur = decodeCursor(q.cursor);
    const rows = await c
      .get('db')
      .select()
      .from(whatsappMessages)
      .where(
        and(
          eq(whatsappMessages.hotelId, hotelId),
          q.status ? eq(whatsappMessages.status, q.status) : undefined,
          q.phone ? eq(whatsappMessages.phoneE164, q.phone.replace(/[\s()-]/g, '')) : undefined,
          cur ? sql`(${whatsappMessages.createdAt}, ${whatsappMessages.id}) < (${cur.t}, ${cur.id})` : undefined,
        ),
      )
      .orderBy(desc(whatsappMessages.createdAt), desc(whatsappMessages.id))
      .limit(q.limit + 1);
    return c.json(page(rows, q.limit));
  });

  r.get('/whatsapp/messages/:id', staff, async (c) => {
    const db = c.get('db');
    const [m] = await db.select().from(whatsappMessages).where(and(eq(whatsappMessages.id, c.req.param('id')), eq(whatsappMessages.hotelId, c.req.param('hotelId')!)));
    if (!m) throw notFound('Message');
    const events = await db.select().from(whatsappMessageEvents).where(eq(whatsappMessageEvents.messageId, m.id)).orderBy(asc(whatsappMessageEvents.receivedAt));
    return c.json({ ...m, events });
  });

  // Retry a failed message (opt-out and consent are checked again).
  r.post('/whatsapp/messages/:id/retry', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const [m] = await db.select().from(whatsappMessages).where(and(eq(whatsappMessages.id, c.req.param('id')), eq(whatsappMessages.hotelId, hotelId)));
    if (!m || m.direction !== 'outbound') throw notFound('Message');
    if (m.status !== 'failed') throw new ApiError(409, 'not_failed', 'Only failed messages can be retried');
    if (!m.reviewId) throw new ApiError(422, 'not_retryable', 'Only reward messages can be retried from here');
    // The failed attempt stays in the log; a new message row is created for the retry.
    const res = await rewardVerifiedReview({ db, config: c.get('config'), whatsapp: c.get('whatsapp') }, m.reviewId);
    return c.json(res);
  });

  return r;
}

/** Mounted at /admin — opt-outs are global (a STOP applies to every hotel). */
export function adminOptOutRoutes() {
  const r = new Hono<AppEnv>();

  r.get('/whatsapp/opt-outs', requireAuth, async (c) => {
    const phone = PhoneE164.parse(c.req.query('phone'));
    const [row] = await c.get('db').select().from(whatsappOptOuts).where(eq(whatsappOptOuts.phoneE164, phone));
    return c.json({ phone, optedOut: Boolean(row), since: row?.optedOutAt ?? null, source: row?.source ?? null });
  });

  // Any staff member can stop messages to a number (e.g. guest asked at the desk).
  r.post('/whatsapp/opt-outs', requireAuth, async (c) => {
    const user = c.get('user')!;
    const b = z.object({ phone: PhoneE164, note: z.string().max(300).optional() }).parse(await c.req.json());
    await c.get('db').insert(whatsappOptOuts).values({ phoneE164: b.phone, source: 'admin', note: b.note ?? `added by ${user.email}` }).onConflictDoNothing();
    await audit(c.get('db'), { actorUserId: user.id, action: 'whatsapp.opt_out', diff: { phone: b.phone } });
    return c.json({ phone: b.phone, optedOut: true }, 201);
  });

  // Only the Thehro team, with a reason — normally the guest re-subscribes by replying START.
  r.delete('/whatsapp/opt-outs/:phone', requireAuth, async (c) => {
    const user = c.get('user')!;
    if (!user.isPlatformAdmin) throw forbidden('Ask the guest to reply START, or contact the Thehro team');
    const phone = PhoneE164.parse(c.req.param('phone'));
    const { reason } = z.object({ reason: z.string().trim().min(10).max(300) }).parse(await c.req.json());
    const del = await c.get('db').delete(whatsappOptOuts).where(eq(whatsappOptOuts.phoneE164, phone)).returning();
    if (!del.length) throw notFound('Opt-out');
    await audit(c.get('db'), { actorUserId: user.id, action: 'whatsapp.opt_out_removed', diff: { phone, reason } });
    return c.body(null, 204);
  });

  return r;
}

const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Mounted at /webhooks. Callback URL for the provider: <PUBLIC_BASE_URL>/webhooks/whatsapp?secret=<WHATSAPP_WEBHOOK_SECRET>
 * Meta: use WHATSAPP_WEBHOOK_SECRET as the "Verify token" too. If WHATSAPP_APP_SECRET is set, the
 * X-Hub-Signature-256 header is also checked.
 */
export function webhookRoutes() {
  const r = new Hono<AppEnv>();

  // Meta's subscription handshake: echo hub.challenge when the verify token matches.
  r.get('/whatsapp', (c) => {
    const expected = c.get('config').WHATSAPP_WEBHOOK_SECRET;
    const token = c.req.query('hub.verify_token') ?? '';
    if (c.req.query('hub.mode') !== 'subscribe' || !expected || !safeEqual(token, expected)) {
      throw new ApiError(403, 'forbidden', 'Bad verify token');
    }
    return c.text(c.req.query('hub.challenge') ?? '');
  });

  r.post('/whatsapp', async (c) => {
    const config = c.get('config');
    const expected = config.WHATSAPP_WEBHOOK_SECRET;
    const given = c.req.query('secret') ?? c.req.header('x-webhook-secret') ?? '';
    if (!expected || !safeEqual(given, expected)) throw new ApiError(401, 'unauthorized', 'Bad webhook secret');
    const raw = await c.req.text();
    if (config.WHATSAPP_APP_SECRET) {
      const sig = c.req.header('x-hub-signature-256') ?? '';
      const want = `sha256=${createHmac('sha256', config.WHATSAPP_APP_SECRET).update(raw).digest('hex')}`;
      if (!safeEqual(sig, want)) throw new ApiError(401, 'unauthorized', 'Bad webhook signature');
    }
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      /* ignore malformed bodies */
    }
    const db = c.get('db');
    const result = c.get('whatsapp').parseWebhook(body);
    await applyWebhook(db, result);
    // "REWARD <code>" from a guest: reply with their reward (free, inside the window they opened).
    for (const inb of result.inbound) {
      const claim = parseClaim(inb.text);
      if (!claim) continue;
      const phone = inb.from.startsWith('+') ? inb.from : `+${inb.from}`;
      await claimRewardByWhatsapp({ db, config, whatsapp: c.get('whatsapp') }, phone, claim);
    }
    // Meta expects a fast 200 for every delivery, or it retries.
    return c.json({ ok: true });
  });
  return r;
}
