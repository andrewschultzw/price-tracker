import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware, authAllowingPasswordChange } from './middleware.js';
import { apiKeyMiddleware, _resetSharedRefusalsForTests } from './apiKey.js';
import { sessionTokenForUser } from './sessions.test-support.js';
import { hashPassword } from './passwords.js';
import { generateRefreshToken, newSessionId } from './tokens.js';
import { createUser, getAllUsersForAdmin, getUserById, storeRefreshToken } from '../db/user-queries.js';
import { createUserApiToken } from '../db/queries.js';
import { noteUserSeen } from './last-seen.js';
import { logger } from '../logger.js';
import authRoutes from '../routes/auth.js';

// Last seen and unpausing (v46): every signed-in request records the day and
// unpauses a paused user; an admin-deactivated user is refused first on every
// path, so is never unpaused. Made-up users and keys only: this repo is public.

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  const whoami = (req: Request, res: Response) => res.json({ userId: req.user!.userId });
  app.get('/api/thing', apiKeyMiddleware, authMiddleware, whoami);
  app.get('/api/flagged-ok', apiKeyMiddleware, authAllowingPasswordChange, whoami);
  return app;
}

const SHARED_KEY = 'shared-key-made-up-0123456789';
const PASSWORD = 'pat-made-up-pass-1';

let app: express.Express;
let userId: number;
const saved = { key: process.env.PRICE_TRACKER_API_KEY, user: process.env.PRICE_TRACKER_API_KEY_USER_ID };

type Row = { last_seen_at: string | null; paused_at: string | null; paused_reason: string | null };
const row = () => getDb().prepare('SELECT last_seen_at, paused_at, paused_reason FROM users WHERE id = ?').get(userId) as Row;
const set = (sql: string, ...args: unknown[]) => getDb().prepare(`UPDATE users SET ${sql} WHERE id = ?`).run(...args, userId);
const pause = (reason = 'inactive') => set(`paused_at = '2026-10-01 03:00:00', paused_reason = ?`, reason);
const unpausedAudits = () => getDb().prepare(
  "SELECT actor_user_id, target_type, target_id, detail FROM audit_log WHERE event = 'user.unpaused'",
).all();
const cookie = () => `access_token=${sessionTokenForUser(getUserById(userId)!)}`;
const today = () => new Date().toISOString().slice(0, 10);

beforeEach(async () => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  _resetSharedRefusalsForTests();
  app = makeApp();
  userId = createUser({ email: 'pat@example.test', password_hash: await hashPassword(PASSWORD), display_name: 'Pat' }).id;
  process.env.PRICE_TRACKER_API_KEY = SHARED_KEY;
  process.env.PRICE_TRACKER_API_KEY_USER_ID = String(userId);
});

afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
  if (saved.key === undefined) delete process.env.PRICE_TRACKER_API_KEY;
  else process.env.PRICE_TRACKER_API_KEY = saved.key;
  if (saved.user === undefined) delete process.env.PRICE_TRACKER_API_KEY_USER_ID;
  else process.env.PRICE_TRACKER_API_KEY_USER_ID = saved.user;
});

describe('last seen', () => {
  it('starts empty for a new user and is set by their first signed-in request', async () => {
    expect(row().last_seen_at).toBeNull();
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(200);
    expect(row().last_seen_at?.slice(0, 10)).toBe(today());
  });

  it('is written once a day: a later request the same day leaves it alone', async () => {
    const earlier = `${today()} 00:00:01`;
    set('last_seen_at = ?', earlier);
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(200);
    expect(row().last_seen_at).toBe(earlier);
  });

  it("moves to today on the first request after an earlier day", async () => {
    set(`last_seen_at = '2026-01-02 08:00:00'`);
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(200);
    expect(row().last_seen_at?.slice(0, 10)).toBe(today());
    // Not paused, so nothing was unpaused.
    expect(unpausedAudits()).toEqual([]);
  });

  it('counts every way of signing in: their own key and the shared key', async () => {
    const key = createUserApiToken(userId, 'extension');
    expect((await request(app).get('/api/thing').set('x-api-key', key.token)).status).toBe(200);
    expect(row().last_seen_at?.slice(0, 10)).toBe(today());

    set(`last_seen_at = '2026-01-02 08:00:00'`);
    expect((await request(app).get('/api/thing').set('x-api-key', SHARED_KEY)).status).toBe(200);
    expect(row().last_seen_at?.slice(0, 10)).toBe(today());
  });

  it('is not moved by a refused request', async () => {
    set(`last_seen_at = '2026-01-02 08:00:00'`);
    expect((await request(app).get('/api/thing').set('Cookie', 'access_token=not-a-token')).status).toBe(401);
    expect((await request(app).get('/api/thing').set('x-api-key', 'pt_wrong-made-up')).status).toBe(401);
    expect(row().last_seen_at).toBe('2026-01-02 08:00:00');
  });

  it("uses the day it's given (UTC), and its time of day", () => {
    set(`last_seen_at = '2026-03-04 23:59:59'`);
    const state = { id: userId, last_seen_at: '2026-03-04 23:59:59', paused_at: null, paused_reason: null };
    noteUserSeen({ ip: undefined }, state, new Date('2026-03-04T23:59:59.500Z'));
    expect(row().last_seen_at).toBe('2026-03-04 23:59:59');
    noteUserSeen({ ip: undefined }, state, new Date('2026-03-05T00:00:07Z'));
    expect(row().last_seen_at).toBe('2026-03-05 00:00:07');
  });

  it('logs a failed write and lets the request through', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    // last_seen_at reads fine (the sign-in check), but the write is refused.
    getDb().exec(`CREATE TRIGGER no_seen BEFORE UPDATE OF last_seen_at ON users BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const res = await request(app).get('/api/thing').set('Cookie', cookie());
    expect(res.status).toBe(200);
    expect(row().last_seen_at).toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ userId, err: expect.any(Error) }),
      'Recording that a signed-in user was seen failed',
    );
  });
});

describe('the admin users list', () => {
  it('carries last seen and paused', () => {
    set(`last_seen_at = '2026-08-01 09:00:00'`);
    pause();
    expect(getAllUsersForAdmin()).toEqual([expect.objectContaining({
      id: userId, last_seen_at: '2026-08-01 09:00:00', paused_at: '2026-10-01 03:00:00', paused_reason: 'inactive',
    })]);
  });
});

describe('unpausing', () => {
  it('a paused user is back on their next signed-in request, audited once with why they were paused', async () => {
    pause('link');
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(200);
    expect(row()).toMatchObject({ paused_at: null, paused_reason: null });
    expect(row().last_seen_at?.slice(0, 10)).toBe(today());
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(200);
    expect(unpausedAudits()).toEqual([{ actor_user_id: userId, target_type: 'user', target_id: userId, detail: 'link' }]);
  });

  it('unpauses even when today is already recorded', async () => {
    set('last_seen_at = ?', `${today()} 00:00:01`);
    pause();
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(200);
    expect(row()).toEqual({ last_seen_at: `${today()} 00:00:01`, paused_at: null, paused_reason: null });
    expect(unpausedAudits()).toHaveLength(1);
  });

  it("by the user's own API key", async () => {
    const key = createUserApiToken(userId, 'extension');
    pause();
    expect((await request(app).get('/api/thing').set('x-api-key', key.token)).status).toBe(200);
    expect(row().paused_at).toBeNull();
  });

  it('by the shared key', async () => {
    pause();
    expect((await request(app).get('/api/thing').set('x-api-key', SHARED_KEY)).status).toBe(200);
    expect(row().paused_at).toBeNull();
  });

  it('by signing in (the page then asks who is signed in)', async () => {
    pause();
    const login = await request(app).post('/api/auth/login').send({ email: 'pat@example.test', password: PASSWORD });
    expect(login.status).toBe(200);
    const cookies = (login.headers['set-cookie'] as unknown as string[]).map(c => c.split(';')[0]).join('; ');
    expect((await request(app).get('/api/auth/me').set('Cookie', cookies)).status).toBe(200);
    expect(row().paused_at).toBeNull();
  });

  it('two requests that both read the row while it was paused unpause and audit once', () => {
    // One process runs each request's read and write together, so this race
    // needs two readers of one database; the same stale snapshot stands in.
    pause();
    const stale = { id: userId, last_seen_at: null, paused_at: '2026-10-01 03:00:00', paused_reason: 'inactive' };
    noteUserSeen({ ip: undefined }, stale);
    noteUserSeen({ ip: undefined }, stale);
    expect(row().paused_at).toBeNull();
    expect(unpausedAudits()).toHaveLength(1);
  });

  it('never unpauses a deactivated user, even from a read that missed the deactivation', () => {
    pause();
    set('is_active = 0');
    noteUserSeen({ ip: undefined }, { id: userId, last_seen_at: null, paused_at: '2026-10-01 03:00:00', paused_reason: 'inactive' });
    expect(row()).toEqual({ last_seen_at: null, paused_at: '2026-10-01 03:00:00', paused_reason: 'inactive' });
    expect(unpausedAudits()).toEqual([]);
  });
});

describe('an admin-deactivated user is never unpaused', () => {
  beforeEach(() => {
    pause();
    set(`last_seen_at = '2026-01-02 08:00:00'`);
  });

  const unchanged = () => {
    expect(row()).toEqual({ last_seen_at: '2026-01-02 08:00:00', paused_at: '2026-10-01 03:00:00', paused_reason: 'inactive' });
    expect(unpausedAudits()).toEqual([]);
  };

  it('signing in is refused', async () => {
    set('is_active = 0');
    const res = await request(app).post('/api/auth/login').send({ email: 'pat@example.test', password: PASSWORD });
    expect(res.status).toBe(401);
    unchanged();
  });

  it('a session they already had is refused, on every route', async () => {
    const c = cookie();
    set('is_active = 0');
    expect((await request(app).get('/api/thing').set('Cookie', c)).status).toBe(401);
    expect((await request(app).get('/api/flagged-ok').set('Cookie', c)).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Cookie', c)).status).toBe(401);
    unchanged();
  });

  it('renewing a session is refused', async () => {
    const refresh = generateRefreshToken();
    storeRefreshToken(userId, refresh, new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    set('is_active = 0');
    expect((await request(app).post('/api/auth/refresh').set('Cookie', `refresh_token=${refresh}`)).status).toBe(401);
    unchanged();
  });

  it('their own API key and the shared key are refused', async () => {
    const key = createUserApiToken(userId, 'extension');
    set('is_active = 0');
    expect((await request(app).get('/api/thing').set('x-api-key', key.token)).status).toBe(401);
    expect((await request(app).get('/api/thing').set('x-api-key', SHARED_KEY)).status).toBe(401);
    unchanged();
  });

  it('reactivating them leaves them paused until they next sign in', async () => {
    set('is_active = 0');
    set('is_active = 1');
    unchanged();
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(200);
    expect(row().paused_at).toBeNull();
  });

  it('a user who must change their password, refused on the shared key, stays paused', async () => {
    set('must_change_password = 1');
    expect((await request(app).get('/api/thing').set('x-api-key', SHARED_KEY)).status).toBe(403);
    expect((await request(app).get('/api/thing').set('Cookie', cookie())).status).toBe(403);
    unchanged();
  });
});
