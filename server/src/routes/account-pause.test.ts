import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { randomBytes } from 'crypto';

// The inactivity reminder's "I don't need my account" link, through the real
// app: opening it changes nothing; only the confirm POST pauses, once, and
// ends every session. Made-up users, keys and documentation IPs only.

vi.mock('../notifications/ntfy.js', () => ({ sendNtfyDigest: vi.fn(async () => true) }));
vi.mock('../notifications/email.js', () => ({ sendEmail: vi.fn(async () => undefined) }));

const { _setDbForTesting, getDb } = await import('../db/connection.js');
const { initializeSchema } = await import('../db/schema.js');
const { initSettingsCrypto, _resetForTests: resetCrypto } = await import('../crypto/settings-crypto.js');
const { createApp } = await import('../app.js');
const { createUser, getUserById, storeRefreshToken } = await import('../db/user-queries.js');
const { createUserApiToken } = await import('../db/queries.js');
const { mintToken, sha256 } = await import('../db/password-resets.js');
const { sqlTime } = await import('../db/inactivity.js');
const { sessionTokenForUser } = await import('../auth/sessions.test-support.js');
const { generateRefreshToken, newSessionId } = await import('../auth/tokens.js');
const { hashPassword } = await import('../auth/passwords.js');
const { PAUSE_LINK_ATTEMPTS } = await import('../auth/rate-limits.js');

type App = ReturnType<typeof createApp>;
let app: App;
let userId: number;
let token: string;
let ipN = 0;
const nextIp = () => `198.51.100.${(ipN++ % 250) + 1}`;
const PASSWORD = 'made-up-pass-987';

const row = () => getDb().prepare(
  'SELECT paused_at, paused_reason, pause_token_hash, token_version FROM users WHERE id = ?',
).get(userId) as { paused_at: string | null; paused_reason: string | null; pause_token_hash: string | null; token_version: number };
const pausedAudits = () => getDb().prepare(
  "SELECT actor_user_id, target_type, target_id, detail FROM audit_log WHERE event = 'user.paused'",
).all();
const check = (t: unknown, ip = nextIp()) => request(app).post('/api/auth/account-pause/check').set('X-Forwarded-For', ip).send({ token: t });
const confirm = (t: unknown, ip = nextIp()) => request(app).post('/api/auth/account-pause/confirm').set('X-Forwarded-For', ip).send({ token: t });

function giveLink(id: number, expiresInMs = 10 * 86_400_000): string {
  const t = mintToken();
  getDb().prepare('UPDATE users SET pause_token_hash = ?, pause_token_expires_at = ? WHERE id = ?')
    .run(sha256(t), sqlTime(new Date(Date.now() + expiresInMs)), id);
  return t;
}

beforeEach(async () => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  app = createApp();
  userId = createUser({ email: 'ada@example.test', password_hash: await hashPassword(PASSWORD), display_name: 'Ada' }).id;
  token = giveLink(userId);
});

afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('opening the link', () => {
  it('changes nothing: a GET of the API path does nothing, and check is read-only', async () => {
    const before = row();
    // No GET route: a 404, or the app's page when a client build is present.
    for (const path of ['/pause-account', '/api/auth/account-pause/confirm', '/api/auth/account-pause/check']) {
      const res = await request(app).get(`${path}?token=${token}`);
      expect([200, 404]).toContain(res.status);
      expect(res.body).not.toEqual({ ok: true });
    }
    expect((await check(token)).body).toEqual({ valid: true });
    expect((await check(token)).body).toEqual({ valid: true });
    expect(row()).toEqual(before);
    expect(pausedAudits()).toEqual([]);
  });

  it('says a bad, expired or used link is not valid', async () => {
    expect((await check('not-a-token')).body).toEqual({ valid: false });
    expect((await check(mintToken())).body).toEqual({ valid: false });
    giveLink(userId, -1000);
    expect((await check(token)).body).toEqual({ valid: false }); // replaced by the newer link
  });
});

describe('confirming', () => {
  it('pauses once, uses up the link, ends every session, and audits with no actor', async () => {
    const cookie = `access_token=${sessionTokenForUser(getUserById(userId)!)}`;
    const refresh = generateRefreshToken();
    storeRefreshToken(userId, refresh, new Date(Date.now() + 86_400_000).toISOString(), newSessionId());

    const res = await confirm(token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(row()).toMatchObject({ paused_reason: 'link', pause_token_hash: null, token_version: 1 });
    expect(row().paused_at).not.toBeNull();
    expect(pausedAudits()).toEqual([{ actor_user_id: null, target_type: 'user', target_id: userId, detail: 'link' }]);

    // An open tab can't unpause them a second later.
    expect((await request(app).get('/api/trackers').set('Cookie', cookie)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('X-Forwarded-For', nextIp()).set('Cookie', `refresh_token=${refresh}`)).status).toBe(401);
    expect(row().paused_at).not.toBeNull();

    // Used up.
    expect((await confirm(token)).status).toBe(400);
    expect((await check(token)).body).toEqual({ valid: false });
    expect(pausedAudits()).toHaveLength(1);
  });

  it('signing in afterwards turns everything back on', async () => {
    await confirm(token);
    const login = await request(app).post('/api/auth/login').set('X-Forwarded-For', nextIp()).send({ email: 'ada@example.test', password: PASSWORD });
    expect(login.status).toBe(200);
    const cookies = (login.headers['set-cookie'] as unknown as string[]).map(c => c.split(';')[0]).join('; ');
    expect((await request(app).get('/api/auth/me').set('Cookie', cookies)).status).toBe(200);
    expect(row().paused_at).toBeNull();
  });

  it("leaves the user's API keys alone; using one is a visit and unpauses", async () => {
    const key = createUserApiToken(userId, 'extension');
    await confirm(token);
    expect((await request(app).get('/api/trackers').set('x-api-key', key.token)).status).toBe(200);
    expect(row().paused_at).toBeNull();
  });

  it('refuses a malformed, unknown or expired link with the same reply, and pauses nobody', async () => {
    const replies = [await confirm('short'), await confirm(42), await confirm(mintToken())];
    const expired = giveLink(userId, -1000);
    replies.push(await confirm(expired));
    for (const r of replies) {
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: 'This link is invalid or has expired', code: 'invalid_or_expired' });
    }
    expect(row().paused_at).toBeNull();
  });

  it("refuses an admin's, a deactivated user's or an already paused user's link", async () => {
    for (const [sql, label] of [
      [`role = 'admin'`, 'admin'],
      ['is_active = 0', 'deactivated'],
      [`paused_at = '2026-12-01 03:00:00', paused_reason = 'inactive'`, 'paused'],
    ] as const) {
      const id = createUser({ email: `${label}@example.test`, password_hash: 'h', display_name: label }).id;
      const link = giveLink(id);
      getDb().prepare(`UPDATE users SET ${sql} WHERE id = ?`).run(id);
      const before = getDb().prepare('SELECT paused_at, paused_reason, token_version FROM users WHERE id = ?').get(id);
      expect((await check(link)).body).toEqual({ valid: false });
      expect((await confirm(link)).status).toBe(400);
      expect(getDb().prepare('SELECT paused_at, paused_reason, token_version FROM users WHERE id = ?').get(id)).toEqual(before);
    }
    expect(pausedAudits()).toEqual([]);
  });

  it(`allows ${PAUSE_LINK_ATTEMPTS} checks or uses per address per 15 minutes`, async () => {
    const ip = '198.51.100.251';
    for (let i = 0; i < PAUSE_LINK_ATTEMPTS; i++) expect((await check(mintToken(), ip)).status).toBe(200);
    expect((await confirm(token, ip)).status).toBe(429);
    expect(row().paused_at).toBeNull();
    expect((await confirm(token)).status).toBe(200);
  });
});
