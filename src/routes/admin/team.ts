import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../app.js';
import type { DbOrTx } from '../../db/client.js';
import { requireHotelRole } from '../../auth/session.js';
import { auditLog, hotelMembers, invitations, users } from '../../db/schema.js';
import { audit } from '../../lib/audit.js';
import { hashToken, randomToken } from '../../lib/crypto.js';
import { ApiError, notFound } from '../../lib/errors.js';

const INVITE_TTL_DAYS = 7;
const RoleSchema = z.enum(['owner', 'staff']);

/** Mounted at /admin/hotels/:hotelId */
export function teamRoutes() {
  const r = new Hono<AppEnv>();
  const owner = requireHotelRole('owner');

  r.get('/members', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const members = await db
      .select({ userId: users.id, email: users.email, fullName: users.fullName, role: hotelMembers.role, lastLoginAt: users.lastLoginAt, joinedAt: hotelMembers.createdAt })
      .from(hotelMembers)
      .innerJoin(users, eq(users.id, hotelMembers.userId))
      .where(eq(hotelMembers.hotelId, hotelId))
      .orderBy(hotelMembers.createdAt);
    const pending = await db
      .select({ id: invitations.id, email: invitations.email, role: invitations.role, expiresAt: invitations.expiresAt })
      .from(invitations)
      .where(and(eq(invitations.hotelId, hotelId), isNull(invitations.acceptedAt), sql`${invitations.expiresAt} > now()`));
    return c.json({ members, pendingInvitations: pending });
  });

  // Returns the invite link so the owner can share it (e.g. on WhatsApp) until an email provider is set up.
  r.post('/invitations', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const body = z.object({ email: z.string().trim().toLowerCase().email(), role: RoleSchema }).parse(await c.req.json());
    const db = c.get('db');
    const config = c.get('config');
    const [already] = await db
      .select({ userId: users.id })
      .from(hotelMembers)
      .innerJoin(users, eq(users.id, hotelMembers.userId))
      .where(and(eq(hotelMembers.hotelId, hotelId), eq(users.email, body.email)));
    if (already) throw new ApiError(409, 'already_member', 'This person is already on the team');

    const token = randomToken();
    const [inv] = await db
      .insert(invitations)
      .values({
        hotelId,
        email: body.email,
        role: body.role,
        tokenHash: hashToken(token, config.APP_SECRET),
        invitedBy: c.get('user')!.id,
        expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000),
      })
      .returning({ id: invitations.id, expiresAt: invitations.expiresAt });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'invitation.create', entityType: 'invitation', entityId: inv!.id, diff: body });
    return c.json({ id: inv!.id, email: body.email, role: body.role, expiresAt: inv!.expiresAt, inviteUrl: `${config.FRONTEND_BASE_URL}/admin/invite/${token}` }, 201);
  });

  r.delete('/invitations/:invitationId', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const db = c.get('db');
    const deleted = await db
      .delete(invitations)
      .where(and(eq(invitations.id, c.req.param('invitationId')), eq(invitations.hotelId, hotelId), isNull(invitations.acceptedAt)))
      .returning({ id: invitations.id });
    if (!deleted.length) throw notFound('Invitation');
    return c.body(null, 204);
  });

  r.patch('/members/:userId', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const userId = c.req.param('userId')!;
    const { role } = z.object({ role: RoleSchema }).parse(await c.req.json());
    const db = c.get('db');
    await db.transaction(async (tx) => {
      const [m] = await tx.select().from(hotelMembers).where(and(eq(hotelMembers.hotelId, hotelId), eq(hotelMembers.userId, userId))).for('update');
      if (!m) throw notFound('Member');
      if (m.role === 'owner' && role !== 'owner') await assertNotLastOwner(tx, hotelId);
      await tx.update(hotelMembers).set({ role }).where(and(eq(hotelMembers.hotelId, hotelId), eq(hotelMembers.userId, userId)));
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'member.role_change', entityType: 'user', entityId: userId, diff: { role } });
    return c.json({ userId, role });
  });

  r.delete('/members/:userId', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const userId = c.req.param('userId')!;
    const db = c.get('db');
    await db.transaction(async (tx) => {
      const [m] = await tx.select().from(hotelMembers).where(and(eq(hotelMembers.hotelId, hotelId), eq(hotelMembers.userId, userId))).for('update');
      if (!m) throw notFound('Member');
      if (m.role === 'owner') await assertNotLastOwner(tx, hotelId);
      await tx.delete(hotelMembers).where(and(eq(hotelMembers.hotelId, hotelId), eq(hotelMembers.userId, userId)));
    });
    await audit(db, { hotelId, actorUserId: c.get('user')!.id, action: 'member.remove', entityType: 'user', entityId: userId });
    return c.body(null, 204);
  });

  r.get('/audit-log', owner, async (c) => {
    const hotelId = c.req.param('hotelId')!;
    const limit = z.coerce.number().int().min(1).max(200).default(50).parse(c.req.query('limit'));
    const rows = await c
      .get('db')
      .select({ id: auditLog.id, action: auditLog.action, entityType: auditLog.entityType, entityId: auditLog.entityId, diff: auditLog.diff, createdAt: auditLog.createdAt, actorEmail: users.email })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.actorUserId))
      .where(eq(auditLog.hotelId, hotelId))
      .orderBy(desc(auditLog.id))
      .limit(limit);
    return c.json({ items: rows });
  });

  return r;
}

async function assertNotLastOwner(db: DbOrTx, hotelId: string) {
  // Lock all owner rows so two concurrent demotions can't both pass this check.
  const owners = await db
    .select({ userId: hotelMembers.userId })
    .from(hotelMembers)
    .where(and(eq(hotelMembers.hotelId, hotelId), eq(hotelMembers.role, 'owner')))
    .for('update');
  if (owners.length <= 1) throw new ApiError(409, 'last_owner', 'A hotel must keep at least one owner');
}
