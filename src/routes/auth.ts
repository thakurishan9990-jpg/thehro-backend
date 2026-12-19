import { and, eq, gt, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.js';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../auth/password.js';
import { clientIp, endSession, requireAuth, revokeAllSessions, startSession } from '../auth/session.js';
import { hotelMembers, hotels, invitations, passwordResets, users } from '../db/schema.js';
import { audit } from '../lib/audit.js';
import { hashToken, randomToken } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { RateLimiter } from '../lib/rate-limit.js';

const Email = z.string().trim().toLowerCase().email().max(254);
const Password = z.string().min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`).max(200);

const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
// Same cost whether or not the email exists, so login timing doesn't reveal accounts.
const DUMMY_HASH = await hashPassword('timing-equaliser-not-a-real-password');

export function authRoutes() {
  const r = new Hono<AppEnv>();
  const loginLimiter = new RateLimiter({ name: 'login', max: 10, windowMs: 15 * 60 * 1000 });
  const forgotLimiter = new RateLimiter({ name: 'forgot', max: 5, windowMs: 60 * 60 * 1000 });

  r.post('/login', async (c) => {
    const body = z.object({ email: Email, password: z.string().max(200) }).parse(await c.req.json());
    if (!(await loginLimiter.hit(c.get('db'), c.get('config').APP_SECRET, `${clientIp(c)}|${body.email}`))) {
      throw new ApiError(429, 'rate_limited', 'Too many attempts. Try again in a few minutes.');
    }
    const db = c.get('db');
    const [user] = await db.select().from(users).where(eq(users.email, body.email));
    const ok = await verifyPassword(user?.passwordHash ?? DUMMY_HASH, body.password);
    if (!user || !ok || user.disabledAt) {
      throw new ApiError(401, 'invalid_credentials', 'Email or password is incorrect');
    }
    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
    await startSession(c, user.id);
    return c.json({ user: { id: user.id, email: user.email, fullName: user.fullName } });
  });

  r.post('/logout', async (c) => {
    await endSession(c);
    return c.body(null, 204);
  });

  r.get('/me', requireAuth, async (c) => {
    const user = c.get('user')!;
    const db = c.get('db');
    const memberships = user.isPlatformAdmin
      ? (await db.select({ id: hotels.id, slug: hotels.slug, name: hotels.name }).from(hotels)).map((h) => ({
          ...h,
          role: 'owner' as const,
        }))
      : await db
          .select({ id: hotels.id, slug: hotels.slug, name: hotels.name, role: hotelMembers.role })
          .from(hotelMembers)
          .innerJoin(hotels, eq(hotels.id, hotelMembers.hotelId))
          .where(eq(hotelMembers.userId, user.id));
    return c.json({
      user: { id: user.id, email: user.email, fullName: user.fullName, isPlatformAdmin: user.isPlatformAdmin },
      hotels: memberships,
    });
  });

  // Always answers 202 so the endpoint can't be used to discover which emails have accounts.
  r.post('/password/forgot', async (c) => {
    const { email } = z.object({ email: Email }).parse(await c.req.json());
    if (!(await forgotLimiter.hit(c.get('db'), c.get('config').APP_SECRET, `${clientIp(c)}|${email}`))) {
      throw new ApiError(429, 'rate_limited', 'Too many requests. Try again later.');
    }
    const db = c.get('db');
    const config = c.get('config');
    const [user] = await db.select({ id: users.id }).from(users).where(and(eq(users.email, email), isNull(users.disabledAt)));
    if (user) {
      const token = randomToken();
      await db.insert(passwordResets).values({
        userId: user.id,
        tokenHash: hashToken(token, config.APP_SECRET),
        expiresAt: new Date(Date.now() + RESET_TTL_MS),
      });
      const link = `${config.FRONTEND_BASE_URL}/admin/reset-password?token=${token}`;
      // TODO(email): send via the email provider once one is chosen. Until then, dev-only log.
      if (config.NODE_ENV !== 'production') console.log(`[dev] password reset link for ${email}: ${link}`);
    }
    return c.json({ ok: true }, 202);
  });

  r.post('/password/reset', async (c) => {
    const body = z.object({ token: z.string().min(20), password: Password }).parse(await c.req.json());
    const db = c.get('db');
    const tokenHash = hashToken(body.token, c.get('config').APP_SECRET);
    const [reset] = await db
      .select()
      .from(passwordResets)
      .where(and(eq(passwordResets.tokenHash, tokenHash), isNull(passwordResets.usedAt), gt(passwordResets.expiresAt, new Date())));
    if (!reset) throw new ApiError(410, 'token_invalid', 'This reset link is invalid or has expired');
    await db.transaction(async (tx) => {
      await tx.update(passwordResets).set({ usedAt: new Date() }).where(eq(passwordResets.id, reset.id));
      await tx.update(users).set({ passwordHash: await hashPassword(body.password) }).where(eq(users.id, reset.userId));
      await revokeAllSessions(tx, reset.userId);
    });
    await audit(db, { actorUserId: reset.userId, action: 'user.password_reset', entityType: 'user', entityId: reset.userId });
    return c.json({ ok: true });
  });

  // Preview an invite before accepting (shows hotel name + whether an account already exists).
  r.get('/invitations/:token', async (c) => {
    const inv = await findOpenInvite(c.get('db'), hashToken(c.req.param('token'), c.get('config').APP_SECRET));
    const [existing] = await c.get('db').select({ id: users.id, hasPassword: users.passwordHash }).from(users).where(eq(users.email, inv.email));
    return c.json({
      email: inv.email,
      role: inv.role,
      hotel: { id: inv.hotelId, name: inv.hotelName },
      accountExists: Boolean(existing?.hasPassword),
    });
  });

  // Accept: new users set a password + name; existing users must supply their current password.
  r.post('/invitations/:token/accept', async (c) => {
    const body = z
      .object({ password: z.string().max(200), fullName: z.string().trim().min(1).max(120).optional() })
      .parse(await c.req.json());
    const db = c.get('db');
    const inv = await findOpenInvite(db, hashToken(c.req.param('token'), c.get('config').APP_SECRET));
    const [existing] = await db.select().from(users).where(eq(users.email, inv.email));

    let userId: string;
    if (existing?.passwordHash) {
      if (!(await verifyPassword(existing.passwordHash, body.password))) {
        throw new ApiError(401, 'invalid_credentials', 'Enter your existing Thehro password to accept');
      }
      userId = existing.id;
    } else {
      const password = Password.parse(body.password);
      if (!body.fullName) throw new ApiError(422, 'validation_failed', 'Your name is required');
      const passwordHash = await hashPassword(password);
      if (existing) {
        await db.update(users).set({ passwordHash, fullName: body.fullName }).where(eq(users.id, existing.id));
        userId = existing.id;
      } else {
        const [created] = await db.insert(users).values({ email: inv.email, passwordHash, fullName: body.fullName }).returning({ id: users.id });
        userId = created!.id;
      }
    }

    await db.transaction(async (tx) => {
      await tx.update(invitations).set({ acceptedAt: new Date() }).where(eq(invitations.id, inv.id));
      await tx
        .insert(hotelMembers)
        .values({ hotelId: inv.hotelId, userId, role: inv.role })
        .onConflictDoUpdate({ target: [hotelMembers.hotelId, hotelMembers.userId], set: { role: inv.role } });
    });
    await audit(db, { hotelId: inv.hotelId, actorUserId: userId, action: 'member.joined', entityType: 'user', entityId: userId, diff: { role: inv.role } });
    await startSession(c, userId);
    return c.json({ ok: true, hotelId: inv.hotelId, role: inv.role });
  });

  return r;
}

async function findOpenInvite(db: AppEnv['Variables']['db'], tokenHash: string) {
  const [inv] = await db
    .select({
      id: invitations.id,
      hotelId: invitations.hotelId,
      email: invitations.email,
      role: invitations.role,
      hotelName: hotels.name,
    })
    .from(invitations)
    .innerJoin(hotels, eq(hotels.id, invitations.hotelId))
    .where(and(eq(invitations.tokenHash, tokenHash), isNull(invitations.acceptedAt), gt(invitations.expiresAt, new Date())));
  if (!inv) throw new ApiError(410, 'invite_invalid', 'This invitation is invalid, used or expired');
  return inv;
}
