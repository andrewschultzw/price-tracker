import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createApp } from '../app.js';
import { APP_KEY_DAYS, createAppKey, findWorkingAppKey, MAX_ACTIVE_APP_KEYS } from '../app-keys/keys.js';
import { appKeyMiddleware } from '../auth/appKey.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { createUserApiToken } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { setUserPassword } from '../db/user-queries.js';
import { createAgentKey } from '../feedback/agent-keys.js';
import { logger } from '../logger.js';

// Made-up users only: this repo is public. Keys are made in each test, never written here.
const NAME = 'Weekend helper';
const DAY = 24 * 60 * 60 * 1000;
const [ANN, BEN] = [1, 2];
let app: express.Express;
/** Today's routes know no app key; this one stands for those that will. */
let withKey: express.Express;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(Buffer.alloc(32, 7).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  // Admins, so that nothing below is refused for the role.
  for (const name of ['Ann', 'Ben']) db.prepare("INSERT INTO users (email, password_hash, display_name, role) VALUES (?, 'h', ?, 'admin')").run(`${name}@household.example`, name);
  vi.clearAllMocks();
  app = createApp();
  withKey = express();
  withKey.use('/with-key', appKeyMiddleware, (req, res) => { res.json({ key: req.appKey, user: req.user ?? null }); });
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

const cookie = (id: number) => `access_token=${sessionToken({ userId: id, email: 'x@household.example', role: 'admin' })}`;
const PATH = '/api/settings/app-keys';
const make = (as: number, name: unknown = NAME) => request(app).post(PATH).set('Cookie', cookie(as)).send({ name });
const newKey = (user: number, now?: number) => {
  const made = createAppKey(user, NAME, now);
  if (!made.ok) throw new Error('no key');
  return { id: made.summary.id, key: made.key };
};
const useKey = (key: string) => request(withKey).get('/with-key').set('X-App-Key', key);
const logged = () => JSON.stringify([logger.info, logger.warn, logger.error, logger.debug].map(f => vi.mocked(f).mock.calls));

describe('a user manages their app keys', () => {
  it('makes one, sees it once, finds it in the list, revokes it', async () => {
    const made = await make(ANN, '  Weekend \n helper ');
    expect(made.status).toBe(201);
    expect(made.headers['cache-control']).toBe('no-store');
    const { key, ...rest } = made.body;
    expect(key).toMatch(/^ptak_[A-Za-z0-9_-]{43}$/);
    expect(rest).toMatchObject({ name: NAME, prefix: key.slice(0, 9), last_used_at: null, revoked_at: null });
    expect(Date.parse(rest.expires_at) - Date.parse(rest.created_at)).toBe(APP_KEY_DAYS * DAY);
    expect((await request(app).get(PATH).set('Cookie', cookie(ANN))).body).toEqual({ keys: [rest] });
    expect((await useKey(key)).status).toBe(200);
    const revoked = await request(app).post(`${PATH}/${rest.id}/revoke`).set('Cookie', cookie(ANN));
    expect(revoked.body.revoked_at).toEqual(expect.any(String));
    expect((await useKey(key)).status).toBe(401);
    // Again: the same answer, the same time, no second entry.
    expect((await request(app).post(`${PATH}/${rest.id}/revoke`).set('Cookie', cookie(ANN))).body).toEqual(revoked.body);
    const audit = getDb().prepare("SELECT event, actor_user_id, target_type, target_id, detail FROM audit_log WHERE event LIKE 'app_key.%' ORDER BY id").all();
    expect(audit).toEqual(['app_key.created', 'app_key.revoked'].map(event => ({ event, actor_user_id: ANN, target_type: 'app_key', target_id: rest.id, detail: null })));
    // Only its hash is stored, and neither it nor its name is logged.
    expect(JSON.stringify(getDb().prepare('SELECT * FROM app_keys').all())).not.toContain(key);
    expect(logged()).not.toContain(key.slice(0, 9));
    expect(logged()).not.toContain('Weekend');
  });

  it('needs a name of 1 to 40 characters that can be seen', async () => {
    for (const bad of [null, 7, '', '   ', '\u200b', 'x'.repeat(41)]) expect((await make(ANN, bad)).status, String(bad)).toBe(400);
    expect((await make(ANN, 'x'.repeat(40))).status).toBe(201);
  });

  it(`has ${MAX_ACTIVE_APP_KEYS} that work at most; revoked and expired ones don't count, nor other people's`, async () => {
    const first = newKey(ANN, Date.now() - (APP_KEY_DAYS + 1) * DAY);
    expect(findWorkingAppKey(first.key)).toEqual({ refused: 'expired', id: first.id });
    const ids = [];
    for (let i = 0; i < MAX_ACTIVE_APP_KEYS; i++) ids.push((await make(ANN)).body.id);
    const full = await make(ANN);
    expect(full.status).toBe(409);
    expect(full.body.error).toBe('You can have 3 app keys. Remove one first.');
    expect((await make(BEN)).status).toBe(201);
    await request(app).post(`${PATH}/${ids[0]}/revoke`).set('Cookie', cookie(ANN));
    expect((await make(ANN)).status).toBe(201);
  });

  it("sees and revokes only their own: someone else's is not found", async () => {
    const theirs = newKey(BEN);
    expect((await request(app).get(PATH).set('Cookie', cookie(ANN))).body).toEqual({ keys: [] });
    for (const id of [theirs.id, 999, 'x']) expect((await request(app).post(`${PATH}/${id}/revoke`).set('Cookie', cookie(ANN))).status).toBe(404);
    expect((await useKey(theirs.key)).status).toBe(200);
  });

  it('is only for a real sign-in: no key of any kind makes, lists or revokes one, even next to a session', async () => {
    const mine = newKey(ANN);
    const agent = createAgentKey(ANN);
    if (!agent.ok) throw new Error('no key');
    const keys = { 'X-API-Key': createUserApiToken(ANN, 'Script').token, 'X-App-Key': mine.key, 'X-Agent-Key': agent.key };
    for (const [header, value] of Object.entries(keys)) {
      for (const session of [undefined, cookie(ANN)]) {
        const calls = [request(app).get(PATH), request(app).post(PATH).send({ name: NAME }), request(app).post(`${PATH}/${mine.id}/revoke`)];
        for (const call of calls) {
          call.set(header, value);
          if (session) call.set('Cookie', session);
          expect((await call).status, `${header} ${session ? 'with' : 'without'} a session`).toBe(401);
        }
      }
    }
    expect((await request(app).get(PATH)).status).toBe(401);
    expect(getDb().prepare('SELECT COUNT(*) AS n, COUNT(revoked_at) AS revoked FROM app_keys').get()).toEqual({ n: 1, revoked: 0 });
  });
});

describe('a presented app key', () => {
  it('gives the request its id and user, never signs it in, and is noted at most once a minute', async () => {
    const { id, key } = newKey(ANN);
    expect((await useKey(key)).body).toEqual({ key: { id, userId: ANN }, user: null });
    const used = getDb().prepare('SELECT last_used_at FROM app_keys').pluck().get();
    expect(used).toEqual(expect.any(String));
    await useKey(key);
    expect(getDb().prepare('SELECT last_used_at FROM app_keys').pluck().get()).toBe(used);
  });

  it('is refused, always with the same words, when it is unknown, revoked or expired, or its account may not sign in', async () => {
    const { id, key } = newKey(ANN);
    const set = (sql: string) => () => getDb().prepare(sql).run();
    const cases: Array<[string, () => unknown, () => unknown]> = [
      ['account', set('UPDATE users SET is_active = 0 WHERE id = 1'), set('UPDATE users SET is_active = 1 WHERE id = 1')],
      ['account', set("UPDATE users SET paused_at = datetime('now'), paused_reason = 'link' WHERE id = 1"), set('UPDATE users SET paused_at = NULL, paused_reason = NULL WHERE id = 1')],
      ['account', set('UPDATE users SET must_change_password = 1 WHERE id = 1'), set('UPDATE users SET must_change_password = 0 WHERE id = 1')],
      ['expired', set("UPDATE app_keys SET expires_at = '2020-01-01T00:00:00.000Z'"), set("UPDATE app_keys SET expires_at = '2999-01-01T00:00:00.000Z'")],
      ['revoked', set("UPDATE app_keys SET revoked_at = '2020-01-01T00:00:00.000Z'"), set('UPDATE app_keys SET revoked_at = NULL')],
    ];
    const answers = [];
    for (const [reason, before, after] of cases) {
      before();
      expect(findWorkingAppKey(key)).toEqual({ refused: reason, id });
      const res = await useKey(key);
      answers.push([res.status, res.body]);
      after();
      expect((await useKey(key)).status).toBe(200);
    }
    for (const wrong of [key.slice(0, -1), `${key}x`, 'ptak_', 'nonsense']) {
      const res = await useKey(wrong);
      answers.push([res.status, res.body]);
    }
    const none = await request(withKey).get('/with-key');
    answers.push([none.status, none.body]);
    getDb().prepare('DELETE FROM users WHERE id = 1').run();
    const gone = await useKey(key);
    answers.push([gone.status, gone.body]);
    expect(new Set(answers.map(a => JSON.stringify(a)))).toEqual(new Set([JSON.stringify([401, { error: 'Authentication required' }])]));
    expect(logged()).not.toContain(key.slice(0, 9));
    expect(logged()).not.toContain('Weekend');
  });

  it('is refused next to any other credential', async () => {
    const { key } = newKey(ANN);
    for (const [header, value] of [['Cookie', cookie(ANN)], ['Authorization', 'Bearer x'], ['X-API-Key', 'x'], ['X-Agent-Key', 'x']]) {
      expect((await useKey(key).set(header, value)).status, header).toBe(400);
    }
  });

  it('is worth nothing in any other header, or on any route there is today; nor another key here', async () => {
    const { key } = newKey(ANN);
    const routes = [
      '/api/trackers', '/api/purchases', '/api/savings', '/api/settings', '/api/settings/api-tokens', '/api/settings/app-keys', '/api/invites', '/api/releases',
      '/api/notifications', '/api/admin/users', '/api/admin/feedback', '/api/admin/audit', '/api/projects', '/api/web-push/devices', '/api/wishlist', '/api/auth/me', '/api/agent/feedback',
    ];
    const forms: Array<[string, string]> = [['X-App-Key', key], ['X-API-Key', key], ['X-Agent-Key', key], ['Authorization', `Bearer ${key}`], ['Cookie', `access_token=${key}`]];
    for (const route of routes) {
      for (const [header, value] of forms) expect((await request(app).get(route).set(header, value)).status, `${route} ${header}`).toBe(401);
    }
    const agent = createAgentKey(ANN);
    if (!agent.ok) throw new Error('no key');
    for (const other of [createUserApiToken(ANN, 'Script').token, agent.key]) expect((await useKey(other)).status).toBe(401);
  });

  it('ends with an account recovery, as API keys do, and not with a password its user changes', () => {
    const { id, key } = newKey(ANN);
    const other = newKey(BEN);
    setUserPassword(ANN, 'h2', { revokeApiTokens: false, mustChange: false });
    expect(findWorkingAppKey(key)).toEqual({ id, userId: ANN });
    setUserPassword(ANN, 'h3', { revokeApiTokens: true, mustChange: false });
    expect(findWorkingAppKey(key)).toEqual({ refused: 'revoked', id });
    expect(findWorkingAppKey(other.key)).toEqual({ id: other.id, userId: BEN });
  });
});
