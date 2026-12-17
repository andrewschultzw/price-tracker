import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';

// A password reset that lands while login (or a password change) is checking
// the old password must win: the request is refused and leaves no session
// behind. Made-up values only.

const hooks = vi.hoisted(() => ({ duringVerify: null as null | (() => void) }));

vi.mock('../auth/passwords.js', () => ({
  hashPassword: async (p: string) => `hash:${p}`,
  verifyPassword: async (p: string, h: string) => {
    hooks.duringVerify?.();
    return h === `hash:${p}`;
  },
}));

const { setUserPassword, getUserById } = await import('../db/user-queries.js');
const { signAccessToken, accessPayloadFor } = await import('../auth/tokens.js');
const { default: authRoutes } = await import('./auth.js');

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  return app;
}

let userId: number;
const refreshRows = () =>
  (getDb().prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?').get(userId) as { n: number }).n;

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'hash:old-pass-123', 'Pat', 'user', 1)`,
  ).run().lastInsertRowid);
  hooks.duringVerify = null;
});

afterEach(() => {
  _setDbForTesting(null);
});

describe('POST /api/auth/login racing a password reset', () => {
  it('refuses a login whose password was reset while it was being checked, and stores no session', async () => {
    hooks.duringVerify = () => {
      hooks.duringVerify = null;
      setUserPassword(userId, 'hash:new-pass-456', { revokeApiTokens: true, mustChange: false });
    };
    const res = await request(makeApp()).post('/api/auth/login').send({ email: 'pat@example.test', password: 'old-pass-123' });
    expect(res.status).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(refreshRows()).toBe(0);
  });

  it('refuses a login for a user deactivated while it was being checked', async () => {
    hooks.duringVerify = () => {
      getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    };
    const res = await request(makeApp()).post('/api/auth/login').send({ email: 'pat@example.test', password: 'old-pass-123' });
    expect(res.status).toBe(401);
    expect(refreshRows()).toBe(0);
  });

  it('still signs in normally', async () => {
    const res = await request(makeApp()).post('/api/auth/login').send({ email: 'pat@example.test', password: 'old-pass-123' });
    expect(res.status).toBe(200);
    expect(refreshRows()).toBe(1);
  });
});

describe('POST /api/auth/change-password racing an admin reset', () => {
  it("lets the reset win: the user's change is refused and writes nothing", async () => {
    const access = `access_token=${signAccessToken(accessPayloadFor(getUserById(userId)!))}`;
    hooks.duringVerify = () => {
      hooks.duringVerify = null;
      setUserPassword(userId, 'hash:Temp-pass-1234', { revokeApiTokens: true, mustChange: true });
    };
    const res = await request(makeApp()).post('/api/auth/change-password').set('Cookie', access)
      .send({ current_password: 'old-pass-123', new_password: 'new-pass-456' });
    expect(res.status).toBe(409);
    expect(res.headers['set-cookie']).toBeUndefined();
    const row = getUserById(userId)!;
    expect(row.password_hash).toBe('hash:Temp-pass-1234');
    expect(row.must_change_password).toBe(1);
    expect(refreshRows()).toBe(0);
  });
});
