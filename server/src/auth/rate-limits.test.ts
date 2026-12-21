import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { storeRefreshToken } from '../db/user-queries.js';
import { generateRefreshToken, newSessionId } from './tokens.js';
import { _resetRefreshGraceForTests } from './refresh-grace.js';
import { mountAuthRateLimits, REFRESH_LIMIT_PER_MINUTE, _resetRateLimitLogForTests } from './rate-limits.js';
import { logger } from '../logger.js';
import authRoutes from '../routes/auth.js';

// Made-up users and documentation IPs only: this repo is public.

/** The same order as app.ts: trust one proxy hop, limits, then the routes. */
function makeApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(cookieParser());
  mountAuthRateLimits(app);
  app.use('/api/auth', authRoutes);
  return app;
}

const A = '203.0.113.10';
const B = '203.0.113.99';
let app: express.Express;

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  _resetRefreshGraceForTests();
  app = makeApp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const renew = (ip: string, cookie?: string) => {
  const r = request(app).post('/api/auth/refresh').set('X-Forwarded-For', ip);
  return cookie ? r.set('Cookie', `refresh_token=${cookie}`) : r;
};

describe('renewal rate limit', () => {
  it('a page load with parallel requests in two tabs stays well under it', async () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
    const token = generateRefreshToken();
    storeRefreshToken(userId, token, new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    // Worst case without the client's single-flight: six requests in each of two tabs.
    const all = await Promise.all(Array.from({ length: 12 }, () => renew(A, token)));
    expect(all.map(r => r.status)).toEqual(Array(12).fill(200));
    const remaining = Math.min(...all.map(r => Number(r.headers['ratelimit-remaining'])));
    expect(remaining).toBeGreaterThanOrEqual(REFRESH_LIMIT_PER_MINUTE - 12);
  });

  it(`allows ${REFRESH_LIMIT_PER_MINUTE} a minute per IP, then answers 429, without touching other IPs`, async () => {
    expect(REFRESH_LIMIT_PER_MINUTE).toBe(60);
    for (let i = 0; i < REFRESH_LIMIT_PER_MINUTE; i++) {
      expect((await renew(A)).status).toBe(401); // no cookie: refused by the route, not the limiter
    }
    const limited = await renew(A);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatch(/too many/i);
    expect((await renew(B)).status).toBe(401);
  });

  it('opens again after a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i <= REFRESH_LIMIT_PER_MINUTE; i++) await renew(A);
    expect((await renew(A)).status).toBe(429);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await renew(A)).status).toBe(401);
  });

  it.each(['//refresh', '/refresh/', '/REFRESH', '///Refresh//', '/refresh?x=1'])(
    'another spelling of the path, %s, is limited too',
    async spelling => {
      for (let i = 0; i < REFRESH_LIMIT_PER_MINUTE; i++) await renew(A);
      const res = await request(app).post(`/api/auth${spelling}`).set('X-Forwarded-For', A);
      expect(res.status).toBe(429);
    },
  );

  it('spellings share one bucket: they cannot be used to get more', async () => {
    for (let i = 0; i < REFRESH_LIMIT_PER_MINUTE; i++) {
      await request(app).post(i % 2 ? '/api/auth//refresh' : '/api/auth/refresh/').set('X-Forwarded-For', A);
    }
    expect((await renew(A)).status).toBe(429);
  });

  it('logs at most once a minute, with a count and no IP', async () => {
    _resetRateLimitLogForTests();
    const warn = vi.spyOn(logger, 'warn');
    for (let i = 0; i < REFRESH_LIMIT_PER_MINUTE + 5; i++) await renew(A);
    const lines = warn.mock.calls.filter(c => c[1] === 'auth: renewal rate limited');
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain(A);
  });

  it('does not count against login or register, and login keeps its own 5 per 15 minutes', async () => {
    for (let i = 0; i <= REFRESH_LIMIT_PER_MINUTE; i++) await renew(A);
    const login = () => request(app).post('/api/auth/login').set('X-Forwarded-For', A)
      .send({ email: 'nobody@example.test', password: 'wrong-password' });
    for (let i = 0; i < 5; i++) expect((await login()).status).not.toBe(429);
    expect((await login()).status).toBe(429);
  });

  it.each(['//login', '/LOGIN/', '//register'])('login and register share one bucket, %s included', async spelling => {
    const post = (path: string) => request(app).post(`/api/auth${path}`).set('X-Forwarded-For', B)
      .send({ email: 'nobody@example.test', password: 'wrong-password' });
    for (let i = 0; i < 5; i++) await post('/login');
    expect((await post(spelling)).status).toBe(429);
  });
});

describe('a rate-limited sign-in is audited', () => {
  const rows = () => getDb().prepare(
    "SELECT event, ip, detail, actor_user_id, target_id FROM audit_log WHERE detail LIKE 'rate limited%' ORDER BY id",
  ).all();

  it('once per address per window (the first refusal), with its address and no account; the 429 is unchanged', async () => {
    const login = (ip: string) => request(app).post('/api/auth/login').set('X-Forwarded-For', ip)
      .send({ email: 'pat@example.test', password: 'wrong-password' });
    for (let i = 0; i < 5; i++) expect((await login(A)).status).toBe(401);
    expect(rows()).toEqual([]);

    const refused = await login(A);
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({ error: 'Too many attempts, please try again later' });
    for (let i = 0; i < 10; i++) expect((await login(A)).status).toBe(429);
    for (let i = 0; i < 6; i++) await login(B);

    expect(rows()).toEqual([
      { event: 'auth.login_failed', ip: A, detail: 'rate limited (5 attempts per 15 minutes)', actor_user_id: null, target_id: null },
      { event: 'auth.login_failed', ip: B, detail: 'rate limited (5 attempts per 15 minutes)', actor_user_id: null, target_id: null },
    ]);
  });

  it('a refused sign-up is not a sign-in: no row', async () => {
    const register = () => request(app).post('/api/auth/register').set('X-Forwarded-For', A)
      .send({ email: 'pat@example.test', password: 'made-up-password', display_name: 'Pat' });
    for (let i = 0; i < 6; i++) await register();
    expect((await register()).status).toBe(429);
    expect(rows()).toEqual([]);
  });

  it('a sign-in refused after a refused sign-up is still audited, once', async () => {
    const login = () => request(app).post('/api/auth/login').set('X-Forwarded-For', A)
      .send({ email: 'pat@example.test', password: 'wrong-password' });
    for (let i = 0; i < 5; i++) expect((await login()).status).toBe(401);
    // The first refusal is a sign-up (they share the counter).
    expect((await request(app).post('/api/auth/register').set('X-Forwarded-For', A)
      .send({ email: 'sam@example.test', password: 'made-up-password', display_name: 'Sam' })).status).toBe(429);
    expect(rows()).toEqual([]);
    for (let i = 0; i < 5; i++) expect((await login()).status).toBe(429);
    expect(rows()).toEqual([
      { event: 'auth.login_failed', ip: A, detail: 'rate limited (5 attempts per 15 minutes)', actor_user_id: null, target_id: null },
    ]);
  });
});
