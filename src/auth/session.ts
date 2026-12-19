import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../app.js';
import type { Config } from '../config.js';
import type { Db, DbOrTx } from '../db/client.js';
import { authSessions, hotelMembers, users } from '../db/schema.js';
import { hashToken, randomToken } from '../lib/crypto.js';
import { forbidden, unauthorized } from '../lib/errors.js';

export const SESSION_COOKIE = 'thehro_session';
const SESSION_DAYS = 30;

export type SessionUser = {
  id: string;
  email: string;
  fullName: string | null;
  isPlatformAdmin: boolean;
  sessionId: string;
};

export type Role = 'owner' | 'staff';
const RANK: Record<Role, number> = { staff: 1, owner: 2 };

function cookieOptions(config: Config) {
  const prod = config.NODE_ENV === 'production';
  return {
    httpOnly: true,
    path: '/',
    // The API (Supabase) and the site (Vercel) are on different sites in production,
    // so the cookie must be SameSite=None; Secure. Locally Lax over http is fine.
    secure: prod,
    sameSite: prod ? ('None' as const) : ('Lax' as const),
  };
}

export function clientIp(c: Context): string | null {
  const fwd = c.req.header('x-forwarded-for');
  return fwd?.split(',')[0]?.trim() || null;
}

export async function startSession(c: Context<AppEnv>, userId: string) {
  const db = c.get('db');
  const config = c.get('config');
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  await db.insert(authSessions).values({
    userId,
    tokenHash: hashToken(token, config.APP_SECRET),
    userAgent: c.req.header('user-agent')?.slice(0, 500) ?? null,
    ip: clientIp(c),
    expiresAt,
  });
  setCookie(c, SESSION_COOKIE, token, { ...cookieOptions(config), expires: expiresAt });
}

export async function endSession(c: Context<AppEnv>) {
  const user = c.get('user');
  if (user) {
    await c.get('db').update(authSessions).set({ revokedAt: new Date() }).where(eq(authSessions.id, user.sessionId));
  }
  deleteCookie(c, SESSION_COOKIE, cookieOptions(c.get('config')));
}

export async function revokeAllSessions(db: DbOrTx, userId: string) {
  await db
    .update(authSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)));
}

/** Loads the logged-in user if there is a valid session cookie. Never rejects. */
export const loadSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const db = c.get('db');
    const [row] = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        isPlatformAdmin: users.isPlatformAdmin,
        sessionId: authSessions.id,
      })
      .from(authSessions)
      .innerJoin(users, eq(users.id, authSessions.userId))
      .where(
        and(
          eq(authSessions.tokenHash, hashToken(token, c.get('config').APP_SECRET)),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, new Date()),
          isNull(users.disabledAt),
        ),
      );
    if (row) c.set('user', row);
  }
  await next();
};

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user')) throw unauthorized();
  await next();
};

/** Returns the caller's role at a hotel (platform admins act as owner), or null. */
export async function roleAt(db: Db, user: SessionUser, hotelId: string): Promise<Role | null> {
  if (user.isPlatformAdmin) return 'owner';
  const [m] = await db
    .select({ role: hotelMembers.role })
    .from(hotelMembers)
    .where(and(eq(hotelMembers.hotelId, hotelId), eq(hotelMembers.userId, user.id)));
  return m?.role ?? null;
}

/** Guards /hotels/:hotelId/... routes. Unknown hotel and no-membership both look like 404/403. */
export function requireHotelRole(min: Role): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) throw unauthorized();
    const hotelId = c.req.param('hotelId');
    if (!hotelId || !/^[0-9a-f-]{36}$/i.test(hotelId)) throw forbidden();
    const role = await roleAt(c.get('db'), user, hotelId);
    if (!role) throw forbidden();
    if (RANK[role] < RANK[min]) throw forbidden(`This needs the ${min} role`);
    c.set('hotelRole', role);
    await next();
  };
}
