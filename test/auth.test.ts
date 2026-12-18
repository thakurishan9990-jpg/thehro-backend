import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { auditLog, passwordResets } from '../src/db/schema.js';
import { hashToken } from '../src/lib/crypto.js';
import { addMember, client, config, db, makeHotel, makeUser, PASSWORD, sql } from './helpers.js';

afterAll(() => sql.end());

describe('login / me / logout', () => {
  it('logs in, returns my hotels, then logs out', async () => {
    const u = await makeUser();
    const h = await makeHotel();
    await addMember(h.id, u.id, 'staff');
    const c = client();

    expect((await c.get('/v1/auth/me')).status).toBe(401);
    expect((await c.login(u.email.toUpperCase())).status).toBe(200); // email is case-insensitive

    const me = await c.get('/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.hotels).toEqual([{ id: h.id, slug: h.slug, name: h.name, role: 'staff' }]);

    expect((await c.post('/v1/auth/logout')).status).toBe(204);
    expect((await c.get('/v1/auth/me')).status).toBe(401);
  });

  it('rejects a wrong password with the same error as an unknown email', async () => {
    const u = await makeUser();
    const wrong = await client().login(u.email, 'not-the-password');
    const unknown = await client().login('nobody@example.com', 'whatever-password');
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.code).toBe(unknown.body.error.code);
  });

  it('rate-limits repeated failed logins', async () => {
    const u = await makeUser();
    const c = client();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await c.login(u.email, 'wrong-password-x')).status;
    expect(last).toBe(429);
  });

  it('validates input', async () => {
    const res = await client().post('/v1/auth/login', { email: 'not-an-email', password: 'x' });
    expect(res.status).toBe(422);
  });
});

describe('password reset', () => {
  it('resets the password with a valid token, once, and logs out other sessions', async () => {
    const u = await makeUser();
    const other = client();
    await other.login(u.email);

    expect((await client().post('/v1/auth/password/forgot', { email: u.email })).status).toBe(202);
    expect((await client().post('/v1/auth/password/forgot', { email: 'ghost@example.com' })).status).toBe(202);

    // Simulate the emailed token: replace the stored hash with one we know.
    const token = 'known-reset-token-abcdefghijklmnop';
    await db.update(passwordResets).set({ tokenHash: hashToken(token, config.APP_SECRET) }).where(eq(passwordResets.userId, u.id));

    const c = client();
    expect((await c.post('/v1/auth/password/reset', { token, password: 'short' })).status).toBe(422);
    expect((await c.post('/v1/auth/password/reset', { token, password: 'brand-new-password' })).status).toBe(200);
    expect((await c.post('/v1/auth/password/reset', { token, password: 'another-password-1' })).status).toBe(410);

    expect((await other.get('/v1/auth/me')).status).toBe(401);
    expect((await client().login(u.email, PASSWORD)).status).toBe(401);
    expect((await client().login(u.email, 'brand-new-password')).status).toBe(200);
  });
});

describe('team & roles', () => {
  it('only owners manage the team; staff are forbidden; outsiders are forbidden', async () => {
    const owner = await makeUser();
    const staff = await makeUser();
    const outsider = await makeUser();
    const h = await makeHotel();
    await addMember(h.id, owner.id, 'owner');
    await addMember(h.id, staff.id, 'staff');

    const s = client();
    await s.login(staff.email);
    expect((await s.get(`/v1/admin/hotels/${h.id}/members`)).status).toBe(403);

    const o = client();
    await o.login(outsider.email);
    expect((await o.get(`/v1/admin/hotels/${h.id}/members`)).status).toBe(403);

    const w = client();
    await w.login(owner.email);
    const list = await w.get(`/v1/admin/hotels/${h.id}/members`);
    expect(list.status).toBe(200);
    expect(list.body.members).toHaveLength(2);
  });

  it('platform admin can manage any hotel', async () => {
    const admin = await makeUser({ admin: true });
    const h = await makeHotel();
    const c = client();
    await c.login(admin.email);
    expect((await c.get(`/v1/admin/hotels/${h.id}/members`)).status).toBe(200);
  });

  it('invites a new staff member who accepts and joins', async () => {
    const owner = await makeUser();
    const h = await makeHotel();
    await addMember(h.id, owner.id, 'owner');
    const w = client();
    await w.login(owner.email);

    const inv = await w.post(`/v1/admin/hotels/${h.id}/invitations`, { email: 'New.Staff@Example.com', role: 'staff' });
    expect(inv.status).toBe(201);
    const token = (inv.body.inviteUrl as string).split('/').pop()!;

    const guest = client();
    const preview = await guest.get(`/v1/auth/invitations/${token}`);
    expect(preview.body).toMatchObject({ email: 'new.staff@example.com', role: 'staff', accountExists: false });

    expect((await guest.post(`/v1/auth/invitations/${token}/accept`, { password: 'staff-password-1' })).status).toBe(422); // name missing
    const ok = await guest.post(`/v1/auth/invitations/${token}/accept`, { password: 'staff-password-1', fullName: 'New Staff' });
    expect(ok.status).toBe(200);
    expect((await guest.get('/v1/auth/me')).body.hotels[0]).toMatchObject({ id: h.id, role: 'staff' });

    // Single use
    expect((await client().post(`/v1/auth/invitations/${token}/accept`, { password: 'staff-password-1', fullName: 'X' })).status).toBe(410);
    // Already a member
    expect((await w.post(`/v1/admin/hotels/${h.id}/invitations`, { email: 'new.staff@example.com', role: 'staff' })).status).toBe(409);
    // Audited
    const log = await db.select().from(auditLog).where(eq(auditLog.hotelId, h.id));
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['invitation.create', 'member.joined']));
  });

  it('existing users must confirm with their current password to accept', async () => {
    const owner = await makeUser();
    const existing = await makeUser();
    const h = await makeHotel();
    await addMember(h.id, owner.id, 'owner');
    const w = client();
    await w.login(owner.email);
    const inv = await w.post(`/v1/admin/hotels/${h.id}/invitations`, { email: existing.email, role: 'owner' });
    const token = (inv.body.inviteUrl as string).split('/').pop()!;

    expect((await client().post(`/v1/auth/invitations/${token}/accept`, { password: 'wrong-password-x' })).status).toBe(401);
    expect((await client().post(`/v1/auth/invitations/${token}/accept`, { password: PASSWORD })).status).toBe(200);
  });

  it('never lets a hotel lose its last owner', async () => {
    const owner = await makeUser();
    const staff = await makeUser();
    const h = await makeHotel();
    await addMember(h.id, owner.id, 'owner');
    await addMember(h.id, staff.id, 'staff');
    const w = client();
    await w.login(owner.email);

    expect((await w.patch(`/v1/admin/hotels/${h.id}/members/${owner.id}`, { role: 'staff' })).status).toBe(409);
    expect((await w.del(`/v1/admin/hotels/${h.id}/members/${owner.id}`)).status).toBe(409);

    // Promote staff, then the original owner can step down.
    expect((await w.patch(`/v1/admin/hotels/${h.id}/members/${staff.id}`, { role: 'owner' })).status).toBe(200);
    expect((await w.patch(`/v1/admin/hotels/${h.id}/members/${owner.id}`, { role: 'staff' })).status).toBe(200);
  });

  it('rejects a malformed hotel id without hitting the database', async () => {
    const u = await makeUser();
    const c = client();
    await c.login(u.email);
    expect((await c.get('/v1/admin/hotels/not-a-uuid/members')).status).toBe(403);
  });
});
