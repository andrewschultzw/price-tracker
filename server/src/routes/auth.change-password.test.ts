import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { logger } from '../logger.js';
import Database from 'better-sqlite3';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware, adminMiddleware, bearerUser } from '../auth/middleware.js';
import { apiKeyMiddleware } from '../auth/apiKey.js';
import { mountAuthRateLimits, CHANGE_PASSWORD_LIMIT } from '../auth/rate-limits.js';
import { sessionTokenForUser } from '../auth/sessions.test-support.js';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { _resetRefreshGraceForTests } from '../auth/refresh-grace.js';
import { createUser, getUserById, storeRefreshToken } from '../db/user-queries.js';
import { newSessionId, signAccessToken, accessPayloadFor } from '../auth/tokens.js';
import { createUserApiToken } from '../db/queries.js';
import authRoutes, { _resetChangePasswordLimitForTests } from './auth.js';
import adminRoutes, { mountResetPassword } from './admin.js';

// The real hashing, but a test can hold one hash open (a logout landing
// during it) and release it, instead of relying on timing.
vi.mock('../auth/passwords.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../auth/passwords.js')>();
  return { ...actual, hashPassword: vi.fn(actual.hashPassword) };
});

// Self-service password change, and must_change_password after an admin
// reset. Made-up users and documentation IPs only: this repo is public.

const IP = '203.0.113.10';

/** The same order as app.ts: trust one proxy hop, limits, the routes. */
function makeApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(cookieParser());
  mountAuthRateLimits(app);
  app.use('/api/auth', authRoutes);
  mountResetPassword(app);
  app.use('/api/admin', apiKeyMiddleware, authMiddleware, adminMiddleware, adminRoutes);
  // A protected route, mounted twice as /api/trackers is in app.ts.
  const whoami = (req: Request, res: Response) => res.json({ userId: req.user!.userId });
  const first = express.Router();
  first.get('/other', whoami);
  const second = express.Router();
  second.get('/me', whoami);
  app.use('/api/thing', apiKeyMiddleware, authMiddleware, first);
  app.use('/api/thing', apiKeyMiddleware, authMiddleware, second);
  return app;
}

const cookieFor = (id: number) => `access_token=${sessionTokenForUser(getUserById(id)!)}`;
const cookieFrom = (res: { headers: Record<string, unknown> }, name: string) =>
  (res.headers['set-cookie'] as string[] | undefined)?.find(c => c.startsWith(`${name}=`))?.split(';')[0];
/**
 * A browser's whole session, as it sends it: an access cookie and a stored
 * refresh token, in one session. (cookieFor alone starts a session of its own.)
 */
function sessionFor(id: number): string {
  const refresh = randomBytes(16).toString('hex');
  const sessionId = newSessionId();
  storeRefreshToken(id, refresh, new Date(Date.now() + 86_400_000).toISOString(), sessionId);
  return `access_token=${signAccessToken(accessPayloadFor(getUserById(id)!, sessionId))}; refresh_token=${refresh}`;
}
/** The session a login (or other sign-in) reply set. */
const sessionFrom = (res: { headers: Record<string, unknown> }) =>
  `${cookieFrom(res, 'access_token')}; ${cookieFrom(res, 'refresh_token')}`;

let app: express.Express;
let adminId: number;
let userId: number;

beforeEach(async () => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  _resetRefreshGraceForTests();
  await _resetChangePasswordLimitForTests();
  app = makeApp();
  adminId = createUser({ email: 'admin@example.test', password_hash: await hashPassword('admin-pass-1'), display_name: 'Admin', role: 'admin' }).id;
  userId = createUser({ email: 'pat@example.test', password_hash: await hashPassword('old-pass-123'), display_name: 'Pat' }).id;
});

afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

const change = (cookie: string | undefined, body: object, ip = IP) => {
  const r = request(app).post('/api/auth/change-password').set('X-Forwarded-For', ip);
  return (cookie ? r.set('Cookie', cookie) : r).send(body);
};
const login = (email: string, password: string) =>
  request(app).post('/api/auth/login').set('X-Forwarded-For', '203.0.113.200').send({ email, password });

describe('POST /api/auth/change-password', () => {
  it('changes the password, ends every other session, and keeps this browser signed in', async () => {
    const otherBrowser = cookieFor(userId);
    storeRefreshToken(userId, 'other-browser-refresh', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    const key = createUserApiToken(userId, 'extension');

    const res = await change(sessionFor(userId), { current_password: 'old-pass-123', new_password: 'new-pass-456' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, revoked_api_tokens: 0 });

    expect(await verifyPassword('new-pass-456', getUserById(userId)!.password_hash)).toBe(true);
    // Another browser: its access token and its refresh token are both dead.
    expect((await request(app).get('/api/thing/me').set('Cookie', otherBrowser)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', 'refresh_token=other-browser-refresh')).status).toBe(401);
    // This browser: fresh cookies that work, including a renewal.
    const access = cookieFrom(res, 'access_token')!;
    const refresh = cookieFrom(res, 'refresh_token')!;
    expect((await request(app).get('/api/thing/me').set('Cookie', access)).status).toBe(200);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', refresh)).status).toBe(200);
    // API keys are kept unless asked.
    expect((await request(app).get('/api/thing/me').set('x-api-key', key.token)).status).toBe(200);
    // The old password no longer signs in; the new one does.
    expect((await login('pat@example.test', 'old-pass-123')).status).toBe(401);
    expect((await login('pat@example.test', 'new-pass-456')).status).toBe(200);
  });

  it("revokes this user's API keys, and only theirs, when the box is ticked", async () => {
    const mine = createUserApiToken(userId, 'extension');
    const admins = createUserApiToken(adminId, 'admin extension');
    const res = await change(sessionFor(userId), {
      current_password: 'old-pass-123', new_password: 'new-pass-456', revoke_api_tokens: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.revoked_api_tokens).toBe(1);
    expect((await request(app).get('/api/thing/me').set('x-api-key', mine.token)).status).toBe(401);
    expect((await request(app).get('/api/thing/me').set('x-api-key', admins.token)).status).toBe(200);
  });

  it('refuses a wrong current password and changes nothing', async () => {
    const session = cookieFor(userId);
    const before = getUserById(userId)!;
    const res = await change(session, { current_password: 'not-my-pass', new_password: 'new-pass-456' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('current_password_incorrect');
    const after = getUserById(userId)!;
    expect(after.password_hash).toBe(before.password_hash);
    expect(after.token_version).toBe(before.token_version);
    expect((await request(app).get('/api/thing/me').set('Cookie', session)).status).toBe(200);
  });

  it.each([
    ['the same password as now', { current_password: 'old-pass-123', new_password: 'old-pass-123' }],
    ['a new password under 8 characters', { current_password: 'old-pass-123', new_password: 'short' }],
    ['a new password over 200 characters', { current_password: 'old-pass-123', new_password: 'x'.repeat(201) }],
    ['no current password', { new_password: 'new-pass-456' }],
    ['revoke_api_tokens that is not a boolean', { current_password: 'old-pass-123', new_password: 'new-pass-456', revoke_api_tokens: 'yes' }],
  ])('refuses %s with 400', async (_label, body) => {
    const before = getUserById(userId)!.password_hash;
    expect((await change(cookieFor(userId), body)).status).toBe(400);
    expect(getUserById(userId)!.password_hash).toBe(before);
  });

  it('refuses an API key, even with a valid session cookie alongside', async () => {
    const key = createUserApiToken(userId, 'extension');
    const body = { current_password: 'old-pass-123', new_password: 'new-pass-456' };
    const keyOnly = await request(app).post('/api/auth/change-password').set('x-api-key', key.token).send(body);
    expect(keyOnly.status).toBe(401);
    const both = await request(app).post('/api/auth/change-password')
      .set('x-api-key', key.token).set('Cookie', cookieFor(userId)).send(body);
    expect(both.status).toBe(401);
    expect(await verifyPassword('old-pass-123', getUserById(userId)!.password_hash)).toBe(true);
  });

  it('refuses a request with no session', async () => {
    expect((await change(undefined, { current_password: 'old-pass-123', new_password: 'new-pass-456' })).status).toBe(401);
  });

  // Several real password hashes: about 2.5 s alone, and past vitest's 5 s
  // default under a full parallel run (seen 2026-12-21).
  it(`limits attempts per user (${CHANGE_PASSWORD_LIMIT} per 15 minutes), from any address, and then ends every session`, { timeout: 20_000 }, async () => {
    // The guesser sends no refresh cookie, so it can't pick what gets ended.
    storeRefreshToken(userId, 'guessing-refresh', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    storeRefreshToken(userId, 'real-user-refresh', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    const session = cookieFor(userId);
    for (let i = 0; i < CHANGE_PASSWORD_LIMIT; i++) {
      const r = await change(session, { current_password: `guess-${i}-xx`, new_password: 'new-pass-456' }, `203.0.113.${20 + i}`);
      expect(r.status).toBe(400);
    }
    const limited = await change(session, { current_password: 'old-pass-123', new_password: 'new-pass-456' }, '203.0.113.99');
    expect(limited.status).toBe(429);
    expect(await verifyPassword('old-pass-123', getUserById(userId)!.password_hash)).toBe(true);
    // Every session of the user is over: cookies cleared, the guessing access
    // token refused, and no refresh token renews. The password still works.
    expect(limited.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringMatching(/^access_token=;/), expect.stringMatching(/^refresh_token=;/),
    ]));
    expect((await request(app).get('/api/thing/me').set('Cookie', session)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', 'refresh_token=guessing-refresh')).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', 'refresh_token=real-user-refresh')).status).toBe(401);
    // Signing in again gives a fresh count: the right password now works.
    const again = await login('pat@example.test', 'old-pass-123');
    expect(again.status).toBe(200);
    const retry = await change(sessionFrom(again), {
      current_password: 'old-pass-123', new_password: 'new-pass-456',
    }, '203.0.113.97');
    expect(retry.status).toBe(200);
    // Another user is not affected.
    const other = await change(sessionFor(adminId), { current_password: 'admin-pass-1', new_password: 'admin-pass-2' }, '203.0.113.98');
    expect(other.status).toBe(200);
  });

  it(`limits attempts per address (${CHANGE_PASSWORD_LIMIT} per 15 minutes), across users`, { timeout: 20_000 }, async () => {
    for (let i = 0; i < CHANGE_PASSWORD_LIMIT; i++) {
      const who = i % 2 === 0 ? userId : adminId;
      expect((await change(cookieFor(who), { current_password: 'wrong-pass-x', new_password: 'new-pass-456' })).status).toBe(400);
    }
    const limited = await change(cookieFor(userId), { current_password: 'old-pass-123', new_password: 'new-pass-456' });
    expect(limited.status).toBe(429);
  });
});

describe('POST /api/auth/change-password: the session must still be live', () => {
  const refreshRows = () =>
    (getDb().prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n;
  const body = { current_password: 'old-pass-123', new_password: 'new-pass-456' };

  // After a logout the session's access token is refused outright (it is
  // bound to the session): the change must not sign the browser back in,
  // nor change anything.
  it('after a logout, refuses (401) and changes nothing: old password works, no new token, no cookies', async () => {
    const session = sessionFor(userId);
    const out = await request(app).post('/api/auth/logout').set('Cookie', session);
    expect(out.status).toBe(200);
    const before = getUserById(userId)!;

    const res = await change(session, body);
    expect(res.status).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(refreshRows()).toBe(0);
    const after = getUserById(userId)!;
    expect(after.password_hash).toBe(before.password_hash);
    expect(after.token_version).toBe(before.token_version);
    expect((await login('pat@example.test', 'old-pass-123')).status).toBe(200);
    expect((await login('pat@example.test', 'new-pass-456')).status).toBe(401);
  });

  /**
   * Send a change, and once its new password is hashing run `during`, then
   * let it finish. The hash is where a request waits longest.
   */
  async function changeWhile(cookie: string, during: () => Promise<void>) {
    const realHash = (await vi.importActual<typeof import('../auth/passwords.js')>('../auth/passwords.js')).hashPassword;
    let hashing!: () => void;
    const hashStarted = new Promise<void>(resolve => { hashing = resolve; });
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(hashPassword).mockImplementationOnce(async password => {
      hashing();
      await released;
      return realHash(password);
    });
    const changing = change(cookie, body).then(r => r);
    await hashStarted;
    try {
      await during();
    } finally {
      release();
    }
    return changing;
  }
  const logoutWith = async (cookie: string) => {
    expect((await request(app).post('/api/auth/logout').set('Cookie', cookie)).status).toBe(200);
  };

  // The race itself: the logout lands while the new password is hashing.
  it('a logout that lands during the new-password hash makes the change refuse (409), password unchanged', async () => {
    const session = sessionFor(userId);
    const before = getUserById(userId)!;

    const res = await changeWhile(session, () => logoutWith(session));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_ended');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(refreshRows()).toBe(0);
    expect(getUserById(userId)!.password_hash).toBe(before.password_hash);
    expect((await login('pat@example.test', 'old-pass-123')).status).toBe(200);
  });

  it("a logout with the access cookie alone, during the hash, refuses it too (the access token's session decides)", async () => {
    const session = sessionFor(userId);
    const res = await changeWhile(session, () => logoutWith(session.split('; ')[0]));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_ended');
  });

  it("another session's logout during the hash doesn't refuse it", async () => {
    const session = sessionFor(userId);
    const res = await changeWhile(session, () => logoutWith(sessionFor(userId)));
    expect(res.status).toBe(200);
  });

  // After a renewal and a logout (with either refresh token), the session's
  // own access token is refused outright.
  it.each([
    ['the new token', (renewed: string, _old: string) => renewed],
    ['the old token (logout follows the rotation)', (_renewed: string, old: string) => old],
  ])('after a renewal and a logout with %s, the old session cannot change it (401)', async (_label, pick) => {
    const session = sessionFor(userId);
    const old = session.split('; ')[1];
    const renewed = await request(app).post('/api/auth/refresh').set('Cookie', old);
    expect(renewed.status).toBe(200);
    await logoutWith(pick(cookieFrom(renewed, 'refresh_token')!, old));
    const before = getUserById(userId)!.password_hash;

    expect((await change(session, body)).status).toBe(401);
    expect(getUserById(userId)!.password_hash).toBe(before);
  });

  // The refresh cookie plays no part: only the access token's session does.
  // None of these lets one user's request touch another user's account.
  it.each([
    ['no refresh cookie at all', () => ''],
    ['an unknown refresh cookie', () => 'refresh_token=not-a-real-token'],
    ["another user's refresh cookie", () => sessionFor(adminId).split('; ')[1]],
    ["another user's just-renewed refresh cookie (a live grace record, theirs)", async () => {
      const theirs = sessionFor(adminId).split('; ')[1];
      expect((await request(app).post('/api/auth/refresh').set('Cookie', theirs)).status).toBe(200);
      return theirs;
    }],
    ['a refresh cookie of a session that has ended', async () => {
      const ended = sessionFor(userId);
      await logoutWith(ended);
      return ended.split('; ')[1];
    }],
  ])('a live session with %s changes it; the other account is untouched', async (_label, refresh) => {
    const extra = await refresh();
    const res = await change([cookieFor(userId), extra].filter(Boolean).join('; '), body);
    expect(res.status).toBe(200);
    expect((await login('pat@example.test', 'new-pass-456')).status).toBe(200);
    expect((await login('admin@example.test', 'admin-pass-1')).status).toBe(200);
  });

  it('a renewal that rotated the token meanwhile is fine (the session lives on in the new row)', async () => {
    const session = sessionFor(userId);
    const refresh = session.split('; ')[1];
    const renewed = await request(app).post('/api/auth/refresh').set('Cookie', refresh);
    expect(renewed.status).toBe(200);
    // The change still carries the old refresh cookie.
    expect((await change(session, body)).status).toBe(200);
  });

  // A renewal whose reply never reached the browser, long enough ago that
  // its grace record is gone: the session lives on in the new row, so the
  // change goes through (the refresh-cookie check refused it, 409).
  it('a renewal reply lost past the grace window: the session is live, so the change goes through', async () => {
    const session = sessionFor(userId);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', session.split('; ')[1])).status).toBe(200);
    _resetRefreshGraceForTests();
    const before = getUserById(userId)!.password_hash;

    const res = await change(session, body);
    expect(res.status).toBe(200);
    expect(getUserById(userId)!.password_hash).not.toBe(before);
  });

  // The same lost reply, then a logout carrying only the old refresh cookie
  // while the change hashes: the replacement row names the session
  // (rotated_from), so the logout ends it and the change is refused.
  it('a renewal reply lost past the grace window, then a logout with the old refresh cookie during the hash: refused (409)', async () => {
    const session = sessionFor(userId);
    const old = session.split('; ')[1];
    expect((await request(app).post('/api/auth/refresh').set('Cookie', old)).status).toBe(200);
    _resetRefreshGraceForTests();
    const before = getUserById(userId)!.password_hash;

    const res = await changeWhile(session, () => logoutWith(old));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_ended');
    expect(getUserById(userId)!.password_hash).toBe(before);
  });

  it('after a successful change, the old refresh token is cut off at once: no grace renewal', async () => {
    const session = sessionFor(userId);
    const res = await change(session, body);
    expect(res.status).toBe(200);
    const old = await request(app).post('/api/auth/refresh').set('Cookie', session.split('; ')[1]);
    expect(old.status).toBe(401);
    expect(cookieFrom(old, 'access_token')).toBeUndefined();
  });

  it('logs the refusal with the user id and no token material', async () => {
    const info = vi.spyOn(logger, 'info');
    onTestFinished(() => info.mockRestore());
    const session = sessionFor(userId);
    await changeWhile(session, () => logoutWith(session));
    expect(info).toHaveBeenCalledWith({ userId }, 'auth: password change refused, this session ended while it was saving');
    const logged = JSON.stringify(info.mock.calls);
    for (const part of session.split('; ')) expect(logged).not.toContain(part.split('=')[1]);
  });
});

describe('must_change_password after an admin reset', () => {
  async function adminResets(): Promise<void> {
    const res = await request(app).post(`/api/admin/users/${userId}/reset-password`)
      .set('Cookie', cookieFor(adminId)).send({ new_password: 'Temp-pass-1234' });
    expect(res.status).toBe(200);
  }

  it('is set by the admin reset and reported by login and /me', async () => {
    expect(getUserById(userId)!.must_change_password).toBe(0);
    await adminResets();
    expect(getUserById(userId)!.must_change_password).toBe(1);

    const res = await login('pat@example.test', 'Temp-pass-1234');
    expect(res.status).toBe(200);
    expect(res.body.must_change_password).toBe(true);
    const me = await request(app).get('/api/auth/me').set('Cookie', cookieFrom(res, 'access_token')!);
    expect(me.status).toBe(200);
    expect(me.body.must_change_password).toBe(true);
  });

  it('refuses everything else with 403, on every mount of a route', async () => {
    await adminResets();
    const session = cookieFrom(await login('pat@example.test', 'Temp-pass-1234'), 'access_token')!;
    for (const path of ['/api/thing/other', '/api/thing/me']) {
      const res = await request(app).get(path).set('Cookie', session);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('password_change_required');
    }
  });

  it('is cleared by the user changing their password, which then opens everything', async () => {
    await adminResets();
    const session = sessionFrom(await login('pat@example.test', 'Temp-pass-1234'));
    const res = await change(session, { current_password: 'Temp-pass-1234', new_password: 'my-own-pass-9' });
    expect(res.status).toBe(200);
    expect(getUserById(userId)!.must_change_password).toBe(0);
    const fresh = cookieFrom(res, 'access_token')!;
    expect((await request(app).get('/api/thing/me').set('Cookie', fresh)).status).toBe(200);
    const me = await request(app).get('/api/auth/me').set('Cookie', fresh);
    expect(me.body.must_change_password).toBe(false);
  });

  it("refuses the user's API key while set (403), and the admin fields on /api/health", async () => {
    const key = createUserApiToken(userId, 'extension');
    getDb().prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(userId);
    const res = await request(app).get('/api/thing/me').set('x-api-key', key.token);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('password_change_required');

    getDb().prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(adminId);
    const adminToken = sessionTokenForUser(getUserById(adminId)!);
    expect(bearerUser(`Bearer ${adminToken}`)).toBeNull();
  });

  it('a renewal keeps the flag: the renewed session is refused too', async () => {
    await adminResets();
    const res = await login('pat@example.test', 'Temp-pass-1234');
    const renewed = await request(app).post('/api/auth/refresh').set('Cookie', cookieFrom(res, 'refresh_token')!);
    expect(renewed.status).toBe(200);
    const again = await request(app).get('/api/thing/me').set('Cookie', cookieFrom(renewed, 'access_token')!);
    expect(again.status).toBe(403);
  });
});
