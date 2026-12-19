import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { storeRefreshToken, deleteAllRefreshTokensForUser } from '../db/user-queries.js';
import { generateRefreshToken, hashToken, verifyAccessToken, newSessionId } from '../auth/tokens.js';
import { REFRESH_GRACE_MS, _resetRefreshGraceForTests } from '../auth/refresh-grace.js';
import { logger } from '../logger.js';
import { authenticateAccessToken } from '../auth/middleware.js';
import authRoutes from './auth.js';

// Made-up users only: this repo is public.

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  return app;
}

function seedUser(email = 'pat@example.test'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

/** A refresh token as login stores it. */
function signedIn(userId: number): string {
  const token = generateRefreshToken();
  storeRefreshToken(userId, token, new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(), newSessionId());
  return token;
}

type Res = Awaited<ReturnType<typeof renew>>;
const renew = (app: express.Express, refresh: string) =>
  request(app).post('/api/auth/refresh').set('Cookie', `refresh_token=${refresh}`);

function cookies(res: Res): string[] {
  const c = res.headers['set-cookie'] as unknown;
  return Array.isArray(c) ? c as string[] : c ? [String(c)] : [];
}
const cookieValue = (res: Res, name: string) =>
  cookies(res).map(c => new RegExp(`^${name}=([^;]*)`).exec(c)?.[1]).find(v => v !== undefined);
const wipes = (res: Res) => cookies(res).some(c => /^(access_token|refresh_token)=;/.test(c));
const refreshRows = (userId: number) =>
  (getDb().prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n;

let app: express.Express;
let userId: number;

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  _resetRefreshGraceForTests();
  app = makeApp();
  userId = seedUser();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('POST /api/auth/refresh: the 30-day expiry', () => {
  const stored = (expiresAt: string) => {
    const token = generateRefreshToken();
    storeRefreshToken(userId, token, expiresAt, newSessionId());
    return token;
  };

  it.each([
    ['as stored (toISOString)', new Date(Date.now() - 60_000).toISOString()],
    ['in SQLite format', new Date(Date.now() - 60_000).toISOString().replace('T', ' ').slice(0, 19)],
    ['unreadable', 'not a date'],
  ])('an expired refresh token, %s, is refused and deleted', async (_label, expiresAt) => {
    const res = await renew(app, stored(expiresAt));
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Refresh token expired');
    expect(refreshRows(userId)).toBe(0);
  });

  it.each([
    ['as stored (toISOString)', new Date(Date.now() + 3_600_000).toISOString()],
    ['in SQLite format', new Date(Date.now() + 3_600_000).toISOString().replace('T', ' ').slice(0, 19)],
  ])('a live refresh token, %s, renews', async (_label, expiresAt) => {
    expect((await renew(app, stored(expiresAt))).status).toBe(200);
  });
});

describe('POST /api/auth/refresh: parallel renewals', () => {
  it('two tabs renew after the access token expired, with the same cookie: both stay signed in', async () => {
    const old = signedIn(userId);
    const [a, b] = await Promise.all([renew(app, old), renew(app, old)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    // Neither response deletes a cookie: a late one must not wipe the fresh session.
    expect(wipes(a) || wipes(b)).toBe(false);
    // Both get an access token for this user; exactly one new refresh token is issued.
    for (const r of [a, b]) expect(verifyAccessToken(cookieValue(r, 'access_token')!).userId).toBe(userId);
    const newRefresh = [a, b].map(r => cookieValue(r, 'refresh_token')).filter(Boolean);
    expect(newRefresh).toHaveLength(1);
    expect(refreshRows(userId)).toBe(1);
    // The tab that now holds the new refresh token renews normally next time.
    const next = await renew(app, newRefresh[0]!);
    expect(next.status).toBe(200);
    expect(cookieValue(next, 'refresh_token')).toBeTruthy();
  });

  it('many parallel requests in one tab renewing at once all succeed', async () => {
    const old = signedIn(userId);
    const all = await Promise.all(Array.from({ length: 6 }, () => renew(app, old)));
    expect(all.map(r => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(all.some(wipes)).toBe(false);
    expect(all.filter(r => cookieValue(r, 'refresh_token')).length).toBe(1);
    expect(refreshRows(userId)).toBe(1);
  });

  it('a late renewal after a second rotation still works while the newest token exists', async () => {
    const a = signedIn(userId);
    const first = await renew(app, a);
    const b = cookieValue(first, 'refresh_token')!;
    const second = await renew(app, b);
    expect(cookieValue(second, 'refresh_token')).toBeTruthy();
    expect((await renew(app, a)).status).toBe(200);
  });
});

describe('POST /api/auth/refresh: the grace window is narrow', () => {
  it('a rotated token outside the window gets 401, without wiping cookies', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const old = signedIn(userId);
    expect((await renew(app, old)).status).toBe(200);
    vi.setSystemTime(Date.now() + REFRESH_GRACE_MS + 1000);
    const late = await renew(app, old);
    expect(late.status).toBe(401);
    expect(wipes(late)).toBe(false);
    expect(cookieValue(late, 'access_token')).toBeUndefined();
  });

  it('an unknown token gets 401, without wiping cookies', async () => {
    const res = await renew(app, generateRefreshToken());
    expect(res.status).toBe(401);
    expect(wipes(res)).toBe(false);
  });

  it('never issues a refresh token, and adds no session, inside the window', async () => {
    const old = signedIn(userId);
    await renew(app, old);
    const graced = await renew(app, old);
    expect(graced.status).toBe(200);
    expect(cookieValue(graced, 'refresh_token')).toBeUndefined();
    expect(refreshRows(userId)).toBe(1);
  });

  it('logout ends it at once: the rotated token no longer renews', async () => {
    const old = signedIn(userId);
    const first = await renew(app, old);
    const access = cookieValue(first, 'access_token')!;
    const current = cookieValue(first, 'refresh_token')!;
    const out = await request(app).post('/api/auth/logout').set('Cookie', `access_token=${access}; refresh_token=${current}`);
    expect(out.status).toBe(200);
    expect((await renew(app, old)).status).toBe(401);
  });

  it('logout after the access token expired still ends the session', async () => {
    const token = signedIn(userId);
    const out = await request(app).post('/api/auth/logout').set('Cookie', `refresh_token=${token}`);
    expect(out.status).toBe(200);
    expect(wipes(out)).toBe(true);
    expect(refreshRows(userId)).toBe(0);
    expect((await renew(app, token)).status).toBe(401);
  });

  it('a logout POST with no cookies (as another site would send) clears nothing', async () => {
    const token = signedIn(userId);
    const forged = await request(app).post('/api/auth/logout');
    expect(forged.status).toBe(200);
    expect(cookies(forged)).toEqual([]);
    expect(refreshRows(userId)).toBe(1);
    expect((await renew(app, token)).status).toBe(200);
  });

  it('logout with only a stale access cookie still clears it', async () => {
    const out = await request(app).post('/api/auth/logout').set('Cookie', 'access_token=stale');
    expect(wipes(out)).toBe(true);
  });

  it('an admin password reset or deactivation (every session deleted) ends it at once', async () => {
    const old = signedIn(userId);
    await renew(app, old);
    deleteAllRefreshTokensForUser(userId);
    expect((await renew(app, old)).status).toBe(401);
  });

  it('a deactivated user gets nothing, even inside the window', async () => {
    const old = signedIn(userId);
    await renew(app, old);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    expect((await renew(app, old)).status).toBe(401);
  });

  it('only for the same user: a token never rotated is not in the window, whoever holds it', async () => {
    const other = seedUser('sam@example.test');
    const theirs = signedIn(other);
    const mine = signedIn(userId);
    await renew(app, mine);
    // Their token was never rotated, so it renews normally, as them.
    const res = await renew(app, theirs);
    expect(verifyAccessToken(cookieValue(res, 'access_token')!).userId).toBe(other);
    // My rotated token renews as me only.
    expect(verifyAccessToken(cookieValue(await renew(app, mine), 'access_token')!).userId).toBe(userId);
  });

  // A renewal's reply can reach the browser after a logout that carried the
  // token it rotated: the logout must end the replacement too.
  const logoutWith = (refresh: string) =>
    request(app).post('/api/auth/logout').set('Cookie', `refresh_token=${refresh}`);

  it('logout with a just-rotated token also ends the token that replaced it', async () => {
    const old = signedIn(userId);
    const late = await renew(app, old); // its reply "arrives" after the logout below
    const replacement = cookieValue(late, 'refresh_token')!;

    const out = await logoutWith(old);
    expect(out.status).toBe(200);
    expect(wipes(out)).toBe(true);
    expect(refreshRows(userId)).toBe(0);

    // The late reply's refresh token can't renew, and the old one gets no grace.
    for (const token of [replacement, old]) {
      const res = await renew(app, token);
      expect(res.status).toBe(401);
      expect(cookieValue(res, 'access_token')).toBeUndefined();
    }
  });

  it('follows a chain of rotations: old -> new -> newer, all ended', async () => {
    const a = signedIn(userId);
    const b = cookieValue(await renew(app, a), 'refresh_token')!;
    const c = cookieValue(await renew(app, b), 'refresh_token')!;
    await logoutWith(a);
    expect(refreshRows(userId)).toBe(0);
    expect((await renew(app, c)).status).toBe(401);
  });

  it('follows a longer chain too: four rotations, the newest ended', async () => {
    const first = signedIn(userId);
    let current = first;
    for (let i = 0; i < 4; i++) current = cookieValue(await renew(app, current), 'refresh_token')!;
    await logoutWith(first);
    expect(refreshRows(userId)).toBe(0);
    expect((await renew(app, current)).status).toBe(401);
  });

  it("ends only this session: the user's other sessions and other users' stay", async () => {
    const other = seedUser('sam@example.test');
    const theirs = signedIn(other);
    const myOtherDevice = signedIn(userId);
    const old = signedIn(userId);
    await renew(app, old);
    await logoutWith(old);
    expect(refreshRows(userId)).toBe(1);
    expect((await renew(app, myOtherDevice)).status).toBe(200);
    expect((await renew(app, theirs)).status).toBe(200);
  });

  // Past the window the rotation record is gone, but the replacement row
  // names the token it replaced (rotated_from), so the logout still ends it.
  it('a logout later than the grace window still ends the replacement', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const old = signedIn(userId);
    const replacement = cookieValue(await renew(app, old), 'refresh_token')!;
    vi.setSystemTime(Date.now() + REFRESH_GRACE_MS + 1000);
    await logoutWith(old);
    expect((await renew(app, replacement)).status).toBe(401);
  });

  it('a cookie two rotations old, past the window, leaves the newest alone (as with any stale cookie)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = signedIn(userId);
    const second = cookieValue(await renew(app, first), 'refresh_token')!;
    const third = cookieValue(await renew(app, second), 'refresh_token')!;
    vi.setSystemTime(Date.now() + REFRESH_GRACE_MS + 1000);
    await logoutWith(first);
    expect((await renew(app, third)).status).toBe(200);
  });

  // The gap (a) left: the access token in a renewal reply that lands after
  // the logout. It belongs to the logged-out session, so it is refused at
  // once, and it cannot renew.
  it("a late reply's access token is refused at once, and cannot renew", async () => {
    const old = signedIn(userId);
    const late = await renew(app, old);
    const access = cookieValue(late, 'access_token')!;
    expect(authenticateAccessToken(access)?.user.userId).toBe(userId);
    await logoutWith(old);
    expect(authenticateAccessToken(access)).toBeNull();
    const res = await request(app).post('/api/auth/refresh')
      .set('Cookie', `access_token=${access}; refresh_token=${cookieValue(late, 'refresh_token')}`);
    expect(res.status).toBe(401);
  });

  it('logs the extra revocation with the user id and count, and no token material', async () => {
    const info = vi.spyOn(logger, 'info');
    const old = signedIn(userId);
    const replacement = cookieValue(await renew(app, old), 'refresh_token')!;
    await logoutWith(old);
    expect(info).toHaveBeenCalledWith({ userId, replacements: 1 }, 'auth: logout also ended a just-rotated refresh token');
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of [old, replacement, hashToken(old), hashToken(replacement)]) expect(logged).not.toContain(secret);
  });

  it('logs each grace use with the user id and no token material', async () => {
    const info = vi.spyOn(logger, 'info');
    const old = signedIn(userId);
    await renew(app, old);
    await renew(app, old);
    expect(info).toHaveBeenCalledWith({ userId }, 'auth: renewed inside the rotation grace window');
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toContain(old);
    expect(logged).not.toContain(hashToken(old));
  });
});
