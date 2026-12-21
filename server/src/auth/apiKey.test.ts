import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { apiKeyMiddleware, SHARED_REFUSAL_LOG_WINDOW_MS, _resetSharedRefusalsForTests } from './apiKey.js';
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
  _resetSharedRefusalsForTests();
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
      expect(lines[0][0]).toEqual({ userId, suppressed: 0 });
    } finally {
      warn.mockRestore();
    }

    // The user picks their own password: the flag clears, and the key works again.
    setUserPassword(userId, 'user-picked-hash', { revokeApiTokens: false, mustChange: false });
    const accepted = await request(makeApp()).get('/').set('X-API-Key', 'test-api-key-123456');
    expect(accepted.status).toBe(200);
    expect(accepted.body.userId).toBe(userId);
  });

  it('a refused key is logged and audited once per user per window, then with how many went unlogged', async () => {
    const userId = Number(process.env.PRICE_TRACKER_API_KEY_USER_ID);
    setUserPassword(userId, 'admin-picked-hash', { revokeApiTokens: true, mustChange: true });
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const refusedLines = () => warn.mock.calls.filter(c => c[1] === 'Shared API key refused: its user must change their password');
    const auditRows = () => getDb().prepare("SELECT detail FROM audit_log WHERE event = 'api_key.shared_refused' ORDER BY id")
      .all() as { detail: string }[];
    try {
      const app = makeApp();
      for (let i = 0; i < 4; i++) {
        expect((await request(app).get('/').set('X-API-Key', 'test-api-key-123456')).status).toBe(403);
        now += 1000;
      }
      expect(refusedLines()).toHaveLength(1);
      expect(auditRows()).toEqual([{ detail: 'its user must change their password' }]);

      // Just inside the window: still quiet. Past it: one more, with the count.
      now = 1_800_000_000_000 + SHARED_REFUSAL_LOG_WINDOW_MS - 1;
      expect((await request(app).get('/').set('X-API-Key', 'test-api-key-123456')).status).toBe(403);
      expect(refusedLines()).toHaveLength(1);
      now = 1_800_000_000_000 + SHARED_REFUSAL_LOG_WINDOW_MS;
      expect((await request(app).get('/').set('X-API-Key', 'test-api-key-123456')).status).toBe(403);
      expect(refusedLines()).toHaveLength(2);
      expect(refusedLines()[1][0]).toEqual({ userId, suppressed: 4 });
      expect(auditRows()[1]).toEqual({ detail: 'its user must change their password (4 more refused since the last entry)' });
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  it('a password change starts afresh: a new admin reset is logged at once, after the refusals left unlogged', async () => {
    const userId = Number(process.env.PRICE_TRACKER_API_KEY_USER_ID);
    setUserPassword(userId, 'admin-picked-hash', { revokeApiTokens: true, mustChange: true });
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => 1_800_000_000_000);
    const suppressedCounts = () => warn.mock.calls
      .filter(c => c[1] === 'Shared API key refused: its user must change their password')
      .map(c => (c[0] as { suppressed: number }).suppressed);
    try {
      const app = makeApp();
      for (let i = 0; i < 3; i++) await request(app).get('/').set('X-API-Key', 'test-api-key-123456');
      expect(suppressedCounts()).toEqual([0]);

      // Another reset within the window: the 2 left unlogged, then the new one.
      setUserPassword(userId, 'second-admin-hash', { revokeApiTokens: true, mustChange: true });
      await request(app).get('/').set('X-API-Key', 'test-api-key-123456');
      expect(suppressedCounts()).toEqual([0, 2, 0]);
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  it('refusals at the end of a burst are reported once the key works again, and never twice', async () => {
    const userId = Number(process.env.PRICE_TRACKER_API_KEY_USER_ID);
    setUserPassword(userId, 'admin-picked-hash', { revokeApiTokens: true, mustChange: true });
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    const suppressedCounts = () => warn.mock.calls
      .filter(c => c[1] === 'Shared API key refused: its user must change their password')
      .map(c => (c[0] as { suppressed: number }).suppressed);
    try {
      const app = makeApp();
      for (let i = 0; i < 3; i++) await request(app).get('/').set('X-API-Key', 'test-api-key-123456');
      setUserPassword(userId, 'user-picked-hash', { revokeApiTokens: false, mustChange: false });
      expect((await request(app).get('/').set('X-API-Key', 'test-api-key-123456')).status).toBe(200);
      expect((await request(app).get('/').set('X-API-Key', 'test-api-key-123456')).status).toBe(200);
      expect(suppressedCounts()).toEqual([0, 2]);
      const details = (getDb().prepare("SELECT detail FROM audit_log WHERE event = 'api_key.shared_refused' ORDER BY id")
        .all() as { detail: string }[]).map(r => r.detail);
      expect(details).toEqual([
        'its user must change their password',
        'its user must change their password (2 more refused since the last entry)',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('a key that works again after one logged refusal writes no further refusal', async () => {
    const userId = Number(process.env.PRICE_TRACKER_API_KEY_USER_ID);
    setUserPassword(userId, 'admin-picked-hash', { revokeApiTokens: true, mustChange: true });
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    try {
      const app = makeApp();
      expect((await request(app).get('/').set('X-API-Key', 'test-api-key-123456')).status).toBe(403);
      setUserPassword(userId, 'user-picked-hash', { revokeApiTokens: false, mustChange: false });
      expect((await request(app).get('/').set('X-API-Key', 'test-api-key-123456')).status).toBe(200);
      expect(warn.mock.calls.filter(c => c[1] === 'Shared API key refused: its user must change their password')).toHaveLength(1);
      expect(getDb().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'api_key.shared_refused'").get()).toEqual({ n: 1 });
    } finally {
      warn.mockRestore();
    }
  });

  it('a user both flagged and deactivated gets the deactivated answer (401), with no refusal logged', async () => {
    const userId = Number(process.env.PRICE_TRACKER_API_KEY_USER_ID);
    setUserPassword(userId, 'admin-picked-hash', { revokeApiTokens: true, mustChange: true });
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(userId);
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    try {
      const res = await request(makeApp()).get('/').set('X-API-Key', 'test-api-key-123456');
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'Invalid API key' });
      expect(warn.mock.calls.map(c => c[1])).toEqual(['API key matched but its user is deactivated']);
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get()).toEqual({ n: 0 });
    } finally {
      warn.mockRestore();
    }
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
