import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware, adminMiddleware, authenticateAccessToken, bearerUser } from './middleware.js';
import { apiKeyMiddleware } from './apiKey.js';
import { sessionToken, sessionTokenForUser } from './sessions.test-support.js';
import { hashPassword } from './passwords.js';
import { _resetRefreshGraceForTests } from './refresh-grace.js';
import {
  createUser, getUserById, setUserPassword, storeRefreshToken,
} from '../db/user-queries.js';
import { newSessionId } from './tokens.js';
import { createUserApiToken, findActiveTokenByHash } from '../db/queries.js';
import { createHash } from 'crypto';
import authRoutes from '../routes/auth.js';
import adminRoutes, { mountResetPassword } from '../routes/admin.js';

// Sessions end when they should: a per-user token version checked on every
// request, live role and active checks, and API keys of inactive users
// refused. All values are made up: this repo is public.

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  mountResetPassword(app);
  app.use('/api/admin', apiKeyMiddleware, authMiddleware, adminMiddleware, adminRoutes);
  // A protected route, mounted twice as /api/trackers is in index.ts.
  const whoami = (req: Request, res: Response) => res.json({ userId: req.user!.userId, role: req.user!.role });
  const first = express.Router();
  first.get('/other', whoami);
  const second = express.Router();
  second.get('/me', whoami);
  app.use('/api/thing', apiKeyMiddleware, authMiddleware, first);
  app.use('/api/thing', apiKeyMiddleware, authMiddleware, second);
  return app;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function tokenFor(id: number): string {
  return sessionTokenForUser(getUserById(id)!);
}
const cookieFor = (id: number) => `access_token=${tokenFor(id)}`;

let app: express.Express;
let adminId: number;
let userId: number;
const savedGlobalKey = { key: process.env.PRICE_TRACKER_API_KEY, user: process.env.PRICE_TRACKER_API_KEY_USER_ID };

beforeEach(async () => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  _resetRefreshGraceForTests();
  app = makeApp();
  adminId = createUser({ email: 'admin@example.test', password_hash: await hashPassword('admin-pass-1'), display_name: 'Admin', role: 'admin' }).id;
  userId = createUser({ email: 'pat@example.test', password_hash: await hashPassword('old-pass-123'), display_name: 'Pat' }).id;
});

afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
  if (savedGlobalKey.key === undefined) delete process.env.PRICE_TRACKER_API_KEY;
  else process.env.PRICE_TRACKER_API_KEY = savedGlobalKey.key;
  if (savedGlobalKey.user === undefined) delete process.env.PRICE_TRACKER_API_KEY_USER_ID;
  else process.env.PRICE_TRACKER_API_KEY_USER_ID = savedGlobalKey.user;
});

describe('token version', () => {
  it('starts at 0 and is carried in the access token', () => {
    expect(getUserById(userId)!.token_version).toBe(0);
    expect(authenticateAccessToken(tokenFor(userId))).toMatchObject({
      user: { userId, role: 'user', tv: 0 },
      mustChangePassword: false,
    });
  });

  it('accepts a token signed before this change (no tv) while the version is 0', async () => {
    const legacy = sessionToken({ userId, email: 'pat@example.test', role: 'user' });
    const res = await request(app).get('/api/thing/me').set('Cookie', `access_token=${legacy}`);
    expect(res.status).toBe(200);
  });

  it('refuses that legacy token once the version has moved on', async () => {
    const legacy = sessionToken({ userId, email: 'pat@example.test', role: 'user' });
    setUserPassword(userId, await hashPassword('new-pass-456'), { revokeApiTokens: false, mustChange: false });
    const res = await request(app).get('/api/thing/me').set('Cookie', `access_token=${legacy}`);
    expect(res.status).toBe(401);
  });
});

describe('setUserPassword', () => {
  it('sets the hash, bumps the version, deletes refresh tokens, and reports revoked keys', async () => {
    storeRefreshToken(userId, 'refresh-a', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    createUserApiToken(userId, 'extension');
    const otherKey = createUserApiToken(adminId, 'admin extension');
    const hash = await hashPassword('new-pass-456');

    expect(setUserPassword(userId, hash, { revokeApiTokens: true, mustChange: false })).toEqual({ updated: true, revokedApiTokens: 1 });

    const row = getUserById(userId)!;
    expect(row.password_hash).toBe(hash);
    expect(row.token_version).toBe(1);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n).toBe(0);
    expect(findActiveTokenByHash(sha256(otherKey.token))).not.toBeNull();
  });

  it('keeps API keys when not asked to revoke them', async () => {
    const key = createUserApiToken(userId, 'extension');
    expect(setUserPassword(userId, await hashPassword('new-pass-456'), { revokeApiTokens: false, mustChange: false }))
      .toEqual({ updated: true, revokedApiTokens: 0 });
    expect(findActiveTokenByHash(sha256(key.token))).not.toBeNull();
  });

  it('is all or nothing: a failing step leaves the password, version and sessions as they were', async () => {
    storeRefreshToken(userId, 'refresh-c', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    const before = getUserById(userId)!;
    // Make the last step (revoking API keys) fail.
    getDb().exec('DROP TABLE user_api_tokens');
    expect(() => setUserPassword(userId, 'some-new-hash', { revokeApiTokens: true, mustChange: false })).toThrow();
    const after = getUserById(userId)!;
    expect(after.password_hash).toBe(before.password_hash);
    expect(after.token_version).toBe(before.token_version);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n).toBe(1);
  });

  it('reports a missing user and changes nothing', async () => {
    expect(setUserPassword(9999, await hashPassword('new-pass-456'), { revokeApiTokens: true, mustChange: false }))
      .toEqual({ updated: false, revokedApiTokens: 0 });
  });
});

describe('access tokens end at once', () => {
  it('after an admin password reset: the old session is refused, the new login must change the password', async () => {
    const before = cookieFor(userId);
    expect((await request(app).get('/api/thing/me').set('Cookie', before)).status).toBe(200);

    const reset = await request(app)
      .post(`/api/admin/users/${userId}/reset-password`)
      .set('Cookie', cookieFor(adminId))
      .send({ new_password: 'Temp-pass-1234' });
    expect(reset.status).toBe(200);

    expect((await request(app).get('/api/thing/me').set('Cookie', before)).status).toBe(401);

    const login = await request(app).post('/api/auth/login').send({ email: 'pat@example.test', password: 'Temp-pass-1234' });
    expect(login.status).toBe(200);
    const fresh = (login.headers['set-cookie'] as unknown as string[]).find(c => c.startsWith('access_token='))!.split(';')[0];
    // The admin knows the temporary password, so it only opens the way to
    // changing it (routes/auth.change-password.test.ts).
    const flagged = await request(app).get('/api/thing/me').set('Cookie', fresh);
    expect(flagged.status).toBe(403);
    expect(flagged.body.code).toBe('password_change_required');
  });

  it('after deactivation', async () => {
    const before = cookieFor(userId);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    expect((await request(app).get('/api/thing/me').set('Cookie', before)).status).toBe(401);
  });

  it('after the user is deleted', async () => {
    const before = cookieFor(userId);
    getDb().prepare('DELETE FROM users WHERE id = ?').run(userId);
    expect((await request(app).get('/api/thing/me').set('Cookie', before)).status).toBe(401);
  });

  it('a demoted admin loses admin routes on the next request (403), and keeps a user session', async () => {
    const second = createUser({ email: 'ops@example.test', password_hash: 'h', display_name: 'Ops', role: 'admin' }).id;
    const before = cookieFor(second);
    expect((await request(app).get('/api/admin/users').set('Cookie', before)).status).toBe(200);

    const demote = await request(app).patch(`/api/admin/users/${second}`).set('Cookie', cookieFor(adminId)).send({ role: 'user' });
    expect(demote.status).toBe(200);

    expect((await request(app).get('/api/admin/users').set('Cookie', before)).status).toBe(403);
    const me = await request(app).get('/api/thing/me').set('Cookie', before);
    expect(me.status).toBe(200);
    expect(me.body.role).toBe('user');
  });

  it('a refused request leaves req.user unset (later middleware never sees a half-checked user)', () => {
    const token = tokenFor(userId);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    const req = { cookies: { access_token: token } } as unknown as Request;
    const status = vi.fn().mockReturnThis();
    const res = { status, json: vi.fn() } as unknown as Response;
    const next = vi.fn();
    authMiddleware(req, res, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it('authenticateAccessToken applies the same checks', () => {
    const token = tokenFor(adminId);
    expect(authenticateAccessToken(token)?.user).toMatchObject({ userId: adminId, role: 'admin' });
    getDb().prepare(`UPDATE users SET role = 'user' WHERE id = ?`).run(adminId);
    expect(authenticateAccessToken(token)?.user).toMatchObject({ role: 'user' });
    getDb().prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(adminId);
    expect(authenticateAccessToken(token)).toBeNull();
    expect(authenticateAccessToken('not-a-jwt')).toBeNull();
  });

  it("bearerUser (/api/health's admin fields) refuses a token from before a password change", async () => {
    const token = tokenFor(adminId);
    expect(bearerUser(`Bearer ${token}`)).toMatchObject({ userId: adminId, role: 'admin' });
    expect(bearerUser(undefined)).toBeNull();
    expect(bearerUser(token)).toBeNull(); // no "Bearer " prefix
    setUserPassword(adminId, await hashPassword('new-pass-456'), { revokeApiTokens: false, mustChange: false });
    expect(bearerUser(`Bearer ${token}`)).toBeNull();
  });
});

describe('refresh after a reset', () => {
  it('no grace renewal: a token rotated just before the reset cannot mint a session after it', async () => {
    const login = await request(app).post('/api/auth/login').send({ email: 'pat@example.test', password: 'old-pass-123' });
    const refreshOf = (res: { headers: Record<string, unknown> }) =>
      (res.headers['set-cookie'] as string[]).find(c => c.startsWith('refresh_token='))!.split(';')[0];
    const r1 = refreshOf(login);
    const rotated = await request(app).post('/api/auth/refresh').set('Cookie', r1);
    expect(rotated.status).toBe(200);

    setUserPassword(userId, await hashPassword('new-pass-456'), { revokeApiTokens: true, mustChange: false });

    expect((await request(app).post('/api/auth/refresh').set('Cookie', r1)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', refreshOf(rotated))).status).toBe(401);
  });

  it('a renewal signs the current version', async () => {
    getDb().prepare('UPDATE users SET token_version = 3 WHERE id = ?').run(userId);
    storeRefreshToken(userId, 'refresh-b', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    const res = await request(app).post('/api/auth/refresh').set('Cookie', 'refresh_token=refresh-b');
    expect(res.status).toBe(200);
    const access = (res.headers['set-cookie'] as unknown as string[]).find(c => c.startsWith('access_token='))!.split(';')[0];
    expect((await request(app).get('/api/thing/me').set('Cookie', access)).status).toBe(200);
  });
});

describe('API keys', () => {
  it("are refused for an inactive user's per-user key", async () => {
    const key = createUserApiToken(userId, 'extension');
    expect((await request(app).get('/api/thing/me').set('x-api-key', key.token)).status).toBe(200);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    expect((await request(app).get('/api/thing/me').set('x-api-key', key.token)).status).toBe(401);
  });

  it("are refused for the global key when its user is inactive", async () => {
    process.env.PRICE_TRACKER_API_KEY = 'global-key-made-up-123';
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(userId);
    expect((await request(app).get('/api/thing/me').set('x-api-key', 'global-key-made-up-123')).status).toBe(200);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    expect((await request(app).get('/api/thing/me').set('x-api-key', 'global-key-made-up-123')).status).toBe(401);
  });

  it("the admin reset revokes the user's keys and leaves other users' keys alone", async () => {
    const mine = createUserApiToken(userId, 'extension');
    const theirs = createUserApiToken(adminId, 'admin extension');
    const reset = await request(app)
      .post(`/api/admin/users/${userId}/reset-password`)
      .set('Cookie', cookieFor(adminId))
      .send({ new_password: 'Temp-pass-1234' });
    expect(reset.status).toBe(200);
    expect((await request(app).get('/api/thing/me').set('x-api-key', mine.token)).status).toBe(401);
    expect((await request(app).get('/api/thing/me').set('x-api-key', theirs.token)).status).toBe(200);
  });
});
