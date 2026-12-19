import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { apiKeyMiddleware } from './apiKey.js';
import { PASSWORD_CHANGE_REQUIRED } from './middleware.js';
import { createUserApiToken } from '../db/queries.js';
import { setUserPassword } from '../db/user-queries.js';
import { logger } from '../logger.js';

function seedUser(email = 'a@x.com'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'A', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

function makeApp(): express.Express {
  const app = express();
  app.use(apiKeyMiddleware, (req, res) => {
    res.json({ userId: req.user?.userId ?? null });
  });
  return app;
}

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  delete process.env.PRICE_TRACKER_API_KEY;
  delete process.env.PRICE_TRACKER_API_KEY_USER_ID;
});

describe('apiKeyMiddleware — user tokens', () => {
  it('valid user token → req.user set', async () => {
    const u = seedUser();
    const t = createUserApiToken(u, 'M');
    const res = await request(makeApp()).get('/').set('X-API-Key', t.token);
    expect(res.body.userId).toBe(u);
  });

  it('updates last_used_at on success', async () => {
    const u = seedUser();
    const t = createUserApiToken(u, 'M');
    await request(makeApp()).get('/').set('X-API-Key', t.token);
    const row = getDb().prepare('SELECT last_used_at FROM user_api_tokens WHERE id = ?').get(t.id) as { last_used_at: number | null };
    expect(row.last_used_at).not.toBeNull();
    expect(row.last_used_at!).toBeGreaterThan(Date.now() - 5000);
  });

  it('revoked token → 401', async () => {
    const u = seedUser();
    const t = createUserApiToken(u, 'M');
    getDb().prepare('UPDATE user_api_tokens SET revoked_at = ? WHERE id = ?').run(Date.now(), t.id);
    const res = await request(makeApp()).get('/').set('X-API-Key', t.token);
    expect(res.status).toBe(401);
  });

  it('unknown token → 401', async () => {
    const res = await request(makeApp()).get('/').set('X-API-Key', 'pt_unknown' + 'x'.repeat(40));
    expect(res.status).toBe(401);
  });

  it('logs a failed key without any of its characters, or the path past the mount point', async () => {
    // The shared key is set, so a mistyped one goes through that branch first.
    process.env.PRICE_TRACKER_API_KEY = 'Sh4redK3yReal';
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(seedUser('admin@x.com'));
    const app = express();
    app.use('/api/buy', apiKeyMiddleware, (_req, res) => { res.json({}); });
    const info = vi.spyOn(logger, 'info').mockImplementation((() => {}) as never);
    try {
      // A near-miss of a real key, and a mistyped shared key, on a path holding a token.
      await request(app).get('/api/buy/Int3ntT0k3n').set('X-API-Key', 'pt_Qz7kWm' + 'x'.repeat(40));
      await request(app).get('/api/buy/Int3ntT0k3n').set('X-API-Key', 'Sh4redK3yTypo');
      const lines = info.mock.calls.filter(c => c[1] === 'api_token_auth_failed').map(c => JSON.stringify(c[0]));
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0])).toEqual({ shape: 'user-key', path: '/api/buy', method: 'GET' });
      expect(JSON.parse(lines[1])).toEqual({ shape: 'other', path: '/api/buy', method: 'GET' });
      expect(lines.join('\n')).not.toMatch(/Qz7k|Sh4r|Int3nt/);
    } finally {
      info.mockRestore();
    }
  });

  it('logs a key that worked with the full path, a buy token redacted', async () => {
    process.env.PRICE_TRACKER_API_KEY = 'Sh4redK3yReal';
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(seedUser('admin@x.com'));
    const t = createUserApiToken(seedUser(), 'M');
    const app = express();
    app.use('/api/buy', apiKeyMiddleware, (_req, res) => { res.json({}); });
    app.use('/api/trackers', apiKeyMiddleware, (_req, res) => { res.json({}); });
    const info = vi.spyOn(logger, 'info').mockImplementation((() => {}) as never);
    try {
      await request(app).post('/api/buy/Int3ntT0k3n/resolve').set('X-API-Key', t.token);
      await request(app).post('/api/buy/Int3ntT0k3n/resolve').set('X-API-Key', 'Sh4redK3yReal');
      await request(app).get('/api/trackers/42').set('X-API-Key', t.token);
      const paths = info.mock.calls.filter(c => c[1] === 'API key auth succeeded').map(c => (c[0] as { path: string }).path);
      expect(paths).toEqual(['/api/buy/[redacted]/resolve', '/api/buy/[redacted]/resolve', '/api/trackers/42']);
      expect(JSON.stringify(info.mock.calls)).not.toContain('Int3nt');
    } finally {
      info.mockRestore();
    }
  });

  it('missing header → next() (delegates to JWT layer)', async () => {
    const res = await request(makeApp()).get('/');
    expect(res.status).toBe(200);
    expect(res.body.userId).toBeNull();
  });
});

describe('apiKeyMiddleware — global PRICE_TRACKER_API_KEY', () => {
  beforeEach(() => {
    process.env.PRICE_TRACKER_API_KEY = 'test-api-key-123456';
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(seedUser('admin@x.com'));
  });

  it('matching global key → req.user set from PRICE_TRACKER_API_KEY_USER_ID', async () => {
    const expectedUserId = Number(process.env.PRICE_TRACKER_API_KEY_USER_ID);
    const res = await request(makeApp()).get('/').set('X-API-Key', 'test-api-key-123456');
    expect(res.body.userId).toBe(expectedUserId);
  });

  it('wrong global key → 401', async () => {
    const res = await request(makeApp()).get('/').set('X-API-Key', 'wrong-key-same-length');
    expect(res.status).toBe(401);
  });

  it('mismatched-length key → 401 without crashing', async () => {
    const res = await request(makeApp()).get('/').set('X-API-Key', 'short');
    expect(res.status).toBe(401);
  });

  it('global key matches but mapped user does not exist → 401', async () => {
    process.env.PRICE_TRACKER_API_KEY_USER_ID = '99999';
    const res = await request(makeApp()).get('/').set('X-API-Key', 'test-api-key-123456');
    expect(res.status).toBe(401);
  });

  it("is refused while its user must change their password (an admin reset), and works again once they have", async () => {
    const userId = Number(process.env.PRICE_TRACKER_API_KEY_USER_ID);
    setUserPassword(userId, 'admin-picked-hash', { revokeApiTokens: true, mustChange: true });
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    try {
      const refused = await request(makeApp()).get('/').set('X-API-Key', 'test-api-key-123456');
      expect(refused.status).toBe(403);
      expect(refused.body).toEqual(PASSWORD_CHANGE_REQUIRED);
      // Once, at warn, with the user id only.
      const lines = warn.mock.calls.filter(c => c[1] === 'Shared API key refused: its user must change their password');
      expect(lines).toHaveLength(1);
      expect(lines[0][0]).toEqual({ userId });
    } finally {
      warn.mockRestore();
    }

    // The user picks their own password: the flag clears, and the key works again.
    setUserPassword(userId, 'user-picked-hash', { revokeApiTokens: false, mustChange: false });
    const accepted = await request(makeApp()).get('/').set('X-API-Key', 'test-api-key-123456');
    expect(accepted.status).toBe(200);
    expect(accepted.body.userId).toBe(userId);
  });

  it('empty header → next() without req.user (treated as absent)', async () => {
    const res = await request(makeApp()).get('/').set('X-API-Key', '');
    expect(res.status).toBe(200);
    expect(res.body.userId).toBeNull();
  });
});

describe('apiKeyMiddleware when API key auth is not configured', () => {
  beforeEach(() => {
    delete process.env.PRICE_TRACKER_API_KEY;
    delete process.env.PRICE_TRACKER_API_KEY_USER_ID;
  });

  it('header set but no global key configured → still tries user-token branch (404 on miss)', async () => {
    // When PRICE_TRACKER_API_KEY is unset, the middleware skips branch 1
    // (global API key). Branch 2 (user-token lookup) runs. Random header
    // value won't match any token → 401.
    const res = await request(makeApp()).get('/').set('X-API-Key', 'random-no-token-matches-this');
    expect(res.status).toBe(401);
  });
});
