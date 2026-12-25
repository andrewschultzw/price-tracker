import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// The audit log through the real app (createApp): every event, what a row
// holds, the admin page's API, and that no secret is ever stored.
// Made-up users, addresses and documentation IPs only: this repo is public.

vi.mock('../notifications/ntfy.js', () => ({ sendNtfyDigest: vi.fn(async () => true) }));
vi.mock('../notifications/email.js', () => ({ sendEmail: vi.fn(async () => undefined) }));
vi.mock('../config.js', async orig => {
  const real = (await orig()) as Record<string, unknown>;
  return { ...real, isEmailConfigured: () => true };
});

const { _setDbForTesting, getDb } = await import('../db/connection.js');
const { initializeSchema } = await import('../db/schema.js');
const { initSettingsCrypto, _resetForTests: resetCrypto } = await import('../crypto/settings-crypto.js');
const { createApp } = await import('../app.js');
const { generateSetupToken } = await import('../routes/auth.js');
const { _drainResetQueueForTests, _resetPerEmailCountsForTests } = await import('../routes/password-reset.js');
const { _resetResetPushCountsForTests } = await import('../auth/reset-notify.js');
const { sendEmail } = await import('../notifications/email.js');
const { logger } = await import('../logger.js');
const { _resetSharedRefusalsForTests } = await import('../auth/apiKey.js');
const { AUDIT_EVENTS, AUDIT_RETENTION_DAYS, audit, listAudit, pruneAudit } = await import('./log.js');
const { runBackfillSweep } = await import('../ai/backfill-cron.js');
const { runInactivitySweep } = await import('../inactivity/sweep.js');

type App = ReturnType<typeof createApp>;
type Row = { id: number; created_at: string; actor_user_id: number | null; event: string;
  target_type: string | null; target_id: number | null; ip: string | null; detail: string | null };

// Every secret the scenario types or is given. None may appear in any row.
const SECRET = {
  adminPassword: 'admin-secret-pass-71',
  patPassword: 'pat-secret-pass-72',
  wrongPassword: 'wrong-secret-guess-73',
  patChanged: 'pat-changed-pass-74',
  adminSet: 'admin-set-pass-75',
  patFromLink: 'pat-link-pass-76',
  sharedKey: 'shared-secret-key-0123456789abcdef',
  tokenName: 'secret-token-name-77',
  strangerEmail: 'stranger@example.test',
};

let app: App;
let ipN = 0;
/** A fresh documentation address per request, so the per-IP limits stay out of the way. */
const nextIp = () => `203.0.113.${(ipN++ % 250) + 1}`;

/** The name=value pairs a response set (session cookies). */
function cookiesOf(res: request.Response): string[] {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return (raw ?? []).map(c => c.split(';')[0]);
}

const rows = () => getDb().prepare('SELECT * FROM audit_log ORDER BY id').all() as Row[];
const eventsOf = () => rows().map(r => r.event);

async function login(email: string, password: string, ip = nextIp()) {
  return request(app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ email, password });
}

beforeEach(() => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  _resetPerEmailCountsForTests();
  _resetResetPushCountsForTests();
  _resetSharedRefusalsForTests();
  vi.mocked(sendEmail).mockReset();
  vi.mocked(sendEmail).mockResolvedValue(undefined);
  delete process.env.PRICE_TRACKER_API_KEY;
  delete process.env.PRICE_TRACKER_API_KEY_USER_ID;
  app = createApp();
});

afterEach(async () => {
  await _drainResetQueueForTests();
  delete process.env.PRICE_TRACKER_API_KEY;
  delete process.env.PRICE_TRACKER_API_KEY_USER_ID;
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});

/**
 * Every audited action, through the real routes. Returns the ids and every
 * secret value the run produced (cookies, keys, codes, links).
 */
async function runEverything() {
  const produced: string[] = [];
  const ip = nextIp();

  // Setup: the first user, an admin.
  const setup = await request(app).post('/api/auth/register').set('X-Forwarded-For', ip).send({
    email: 'admin@example.test', password: SECRET.adminPassword, display_name: 'Admin', setup_token: generateSetupToken(),
  });
  expect(setup.status).toBe(201);
  const adminId = setup.body.id as number;
  const adminLogin = await login('admin@example.test', SECRET.adminPassword);
  expect(adminLogin.status).toBe(200);
  const adminCookie = cookiesOf(adminLogin).join('; ');
  produced.push(...cookiesOf(setup), ...cookiesOf(adminLogin));
  const asAdmin = <T extends request.Test>(t: T) => t.set('Cookie', adminCookie).set('X-Forwarded-For', nextIp());

  // Invites: one from the admin page, one from the user-facing route.
  const invite = await asAdmin(request(app).post('/api/admin/invites')).send({});
  expect(invite.status).toBe(201);
  const userInvite = await asAdmin(request(app).post('/api/invites')).send({});
  expect(userInvite.status).toBe(201);
  produced.push(invite.body.code, userInvite.body.code);

  // A user signs up with the invite and signs in (wrong, unknown, right).
  const reg = await request(app).post('/api/auth/register').set('X-Forwarded-For', nextIp()).send({
    email: 'pat@example.test', password: SECRET.patPassword, display_name: 'Pat', invite_code: invite.body.code,
  });
  expect(reg.status).toBe(201);
  const patId = reg.body.id as number;
  produced.push(...cookiesOf(reg));
  expect((await login('pat@example.test', SECRET.wrongPassword)).status).toBe(401);
  expect((await login(SECRET.strangerEmail, SECRET.wrongPassword)).status).toBe(401);
  const patLogin = await login('pat@example.test', SECRET.patPassword);
  expect(patLogin.status).toBe(200);
  let patCookie = cookiesOf(patLogin).join('; ');
  produced.push(...cookiesOf(patLogin));

  // API keys: made and revoked.
  const tok = await request(app).post('/api/settings/api-tokens').set('Cookie', patCookie).send({ name: SECRET.tokenName });
  expect(tok.status).toBe(201);
  produced.push(tok.body.token);
  expect((await request(app).delete(`/api/settings/api-tokens/${tok.body.id}`).set('Cookie', patCookie)).status).toBeLessThan(300);

  // App keys: made and revoked.
  const appKey = await request(app).post('/api/settings/app-keys').set('Cookie', patCookie).send({ name: SECRET.tokenName });
  expect(appKey.status).toBe(201);
  produced.push(appKey.body.key);
  expect((await request(app).post(`/api/settings/app-keys/${appKey.body.id}/revoke`).set('Cookie', patCookie)).status).toBe(200);

  // Pat changes their password.
  const changed = await request(app).post('/api/auth/change-password').set('Cookie', patCookie).set('X-Forwarded-For', nextIp())
    .send({ current_password: SECRET.patPassword, new_password: SECRET.patChanged });
  expect(changed.status).toBe(200);
  produced.push(...cookiesOf(changed));
  patCookie = cookiesOf(changed).join('; ') || patCookie;

  // The admin resets it; the shared key for Pat is then refused.
  expect((await asAdmin(request(app).post(`/api/admin/users/${patId}/reset-password`)).send({ new_password: SECRET.adminSet })).status).toBe(200);
  process.env.PRICE_TRACKER_API_KEY = SECRET.sharedKey;
  process.env.PRICE_TRACKER_API_KEY_USER_ID = String(patId);
  expect((await request(app).get('/api/trackers').set('X-API-Key', SECRET.sharedKey).set('X-Forwarded-For', nextIp())).status).toBe(403);

  // An emailed reset link: asked, approved, used. Then one asked and denied.
  expect((await request(app).post('/api/auth/password-reset/request').set('X-Forwarded-For', nextIp()).send({ email: 'pat@example.test' })).status).toBe(202);
  await _drainResetQueueForTests();
  const [first] = getDb().prepare('SELECT id FROM password_reset_requests ORDER BY id').all() as { id: number }[];
  expect((await asAdmin(request(app).post(`/api/admin/password-resets/${first.id}/approve`)).send({})).status).toBe(200);
  const mail = vi.mocked(sendEmail).mock.calls.at(-1)![1] as { text: string };
  const link = /#t=([A-Za-z0-9_-]{43})/.exec(mail.text)![1];
  produced.push(link);
  expect((await request(app).post('/api/auth/password-reset/complete').set('X-Forwarded-For', nextIp())
    .send({ token: link, new_password: SECRET.patFromLink })).status).toBe(200);
  expect((await request(app).post('/api/auth/password-reset/request').set('X-Forwarded-For', nextIp()).send({ email: 'pat@example.test' })).status).toBe(202);
  await _drainResetQueueForTests();
  const second = (getDb().prepare('SELECT id FROM password_reset_requests ORDER BY id DESC').get() as { id: number }).id;
  expect((await asAdmin(request(app).post(`/api/admin/password-resets/${second}/deny`)).send({})).status).toBe(200);

  // Agent keys and a patient-browser store.
  const key = await asAdmin(request(app).post('/api/admin/feedback/agent-keys')).send({});
  expect(key.status).toBe(201);
  produced.push(key.body.key);
  expect((await asAdmin(request(app).post(`/api/admin/feedback/agent-keys/${key.body.id}/revoke`)).send({})).status).toBe(200);
  getDb().prepare('INSERT INTO browser_box_hosts (host, paused_until_ms, deny_step, last_ping_day) VALUES (?, ?, 1, NULL)')
    .run('store.example', Date.now() + 86_400_000);
  expect((await asAdmin(request(app).post('/api/admin/browser-box/hosts/store.example/resume')).send({})).status).toBe(200);

  // Pat, unseen for 61 days, is reminded by the nightly job, and pauses the
  // account from the email's link.
  getDb().prepare(`UPDATE users SET last_seen_at = datetime('now', '-61 days') WHERE id = ?`).run(patId);
  expect((await runInactivitySweep()).reminded).toBe(1);
  const reminder = vi.mocked(sendEmail).mock.calls.at(-1)![1] as { text: string };
  const pauseLink = /pause-account#t=([A-Za-z0-9_-]{43})/.exec(reminder.text)![1];
  produced.push(pauseLink);
  expect((await request(app).post('/api/auth/account-pause/confirm').set('X-Forwarded-For', nextIp())
    .send({ token: pauseLink })).status).toBe(200);

  // The admin, paused for inactivity, is back on their next request.
  getDb().prepare(`UPDATE users SET paused_at = datetime('now'), paused_reason = 'inactive' WHERE id = ?`).run(adminId);
  expect((await asAdmin(request(app).get('/api/trackers'))).status).toBe(200);

  // Admin changes to the account, then its deletion.
  for (const body of [{ is_active: 0 }, { is_active: 1 }, { role: 'admin' }]) {
    expect((await asAdmin(request(app).patch(`/api/admin/users/${patId}`)).send(body)).status).toBe(200);
  }
  // Deleted: Pat, who signed up with an invite (v43 lets that go through).
  expect((await asAdmin(request(app).delete(`/api/admin/users/${patId}`))).status).toBe(204);

  // The admin signs out.
  expect((await request(app).post('/api/auth/logout').set('Cookie', adminCookie).set('X-Forwarded-For', ip)).status).toBe(200);

  return { adminId, patId, adminCookie, produced: produced.filter(Boolean), ip, userInviteId: userInvite.body.id as number, adminInviteId: invite.body.id as number };
}

// The tests below sign up, sign in and change passwords with real hashes:
// about 2 s each alone, so under a loaded full run vitest's 5 s default is
// too tight (it timed out once). Each has 20 s.
describe('the audit log', { timeout: 20_000 }, () => {
  it('records every event, once each, with who, whom and from where', async () => {
    const { adminId, patId, ip, userInviteId, adminInviteId } = await runEverything();

    expect(eventsOf()).toEqual([
      'user.registered', 'auth.login', 'invite.created', 'invite.created', 'user.registered', 'invite.used',
      'auth.login_failed', 'auth.login_failed', 'auth.login',
      'api_token.created', 'api_token.revoked', 'app_key.created', 'app_key.revoked', 'password.changed', 'password.admin_reset', 'api_key.shared_refused',
      'password_reset.approved', 'password_reset.link_used', 'password_reset.denied',
      'agent_key.created', 'agent_key.revoked', 'browser_box.store_resumed',
      'user.inactivity_reminded', 'user.paused', 'user.unpaused',
      'user.deactivated', 'user.reactivated', 'user.role_changed', 'user.deleted', 'auth.logout',
    ]);
    // The scenario covers the whole list.
    expect(new Set(eventsOf())).toEqual(new Set(AUDIT_EVENTS));

    const all = rows();
    const one = (event: string, n = 0) => all.filter(r => r.event === event)[n];
    expect(one('user.registered')).toMatchObject({ actor_user_id: adminId, target_type: 'user', target_id: adminId, ip, detail: 'first user (setup), admin' });
    expect(one('user.registered', 1)).toMatchObject({ actor_user_id: patId, target_id: patId, detail: 'with an invite' });
    expect(one('user.inactivity_reminded')).toMatchObject({ actor_user_id: null, target_type: 'user', target_id: patId, ip: null, detail: null });
    expect(one('user.paused')).toMatchObject({ actor_user_id: null, target_type: 'user', target_id: patId, ip: expect.any(String), detail: 'link' });
    expect(one('user.unpaused')).toMatchObject({ actor_user_id: adminId, target_type: 'user', target_id: adminId, ip: expect.any(String), detail: 'inactive' });
    expect(one('invite.created', 1)).toMatchObject({ actor_user_id: adminId, target_type: 'invite', target_id: userInviteId });
    expect(one('invite.used')).toMatchObject({ actor_user_id: patId, target_type: 'invite', target_id: adminInviteId });
    expect(one('auth.login_failed')).toMatchObject({ actor_user_id: null, target_type: 'user', target_id: patId, detail: 'wrong password' });
    expect(one('auth.login_failed', 1)).toMatchObject({ actor_user_id: null, target_type: null, target_id: null, detail: 'no such account' });
    expect(one('password.changed')).toMatchObject({ actor_user_id: patId, target_id: patId });
    expect(one('password.admin_reset')).toMatchObject({ actor_user_id: adminId, target_type: 'user', target_id: patId });
    expect(one('api_key.shared_refused')).toMatchObject({ actor_user_id: null, target_type: 'user', target_id: patId });
    expect(one('password_reset.approved')).toMatchObject({ actor_user_id: adminId, target_id: patId });
    expect(one('password_reset.link_used')).toMatchObject({ actor_user_id: null, target_id: patId });
    expect(one('browser_box.store_resumed')).toMatchObject({ actor_user_id: adminId, target_type: 'store', detail: 'store.example' });
    expect(one('user.role_changed')).toMatchObject({ actor_user_id: adminId, target_id: patId, detail: 'user -> admin' });
    expect(one('user.deleted')).toMatchObject({ actor_user_id: adminId, target_type: 'user', target_id: patId });
    expect(one('auth.logout')).toMatchObject({ actor_user_id: adminId, target_id: adminId, ip });
    for (const r of all) expect(r.created_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  });

  it('never stores a password, key, code, link, cookie, typed email or request body', async () => {
    const { produced } = await runEverything();
    const stored = JSON.stringify(rows());
    const secrets = [...Object.values(SECRET), ...produced];
    expect(secrets.length).toBeGreaterThan(Object.keys(SECRET).length + 8);
    for (const s of secrets) {
      expect(s.length).toBeGreaterThan(8);
      expect(stored).not.toContain(s);
      // A cookie's value alone, too.
      const value = s.includes('=') ? s.slice(s.indexOf('=') + 1) : s;
      expect(stored).not.toContain(value);
    }
    // No address of any kind: rows name users by id.
    expect(stored).not.toContain('@');
  });

  it('a session with nothing named logs no sign-out', async () => {
    expect((await request(app).post('/api/auth/logout').set('X-Forwarded-For', nextIp())).status).toBe(200);
    expect(rows()).toEqual([]);
  });

  it('a failed write is logged at error and the request still succeeds', async () => {
    const token = generateSetupToken();
    getDb().exec(`CREATE TRIGGER audit_log_refuse BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'refused for the test'); END;`);
    const err = vi.spyOn(logger, 'error');
    const res = await request(app).post('/api/auth/register').set('X-Forwarded-For', nextIp()).send({
      email: 'admin@example.test', password: SECRET.adminPassword, display_name: 'Admin', setup_token: token,
    });
    expect(res.status).toBe(201);
    const calls = err.mock.calls.filter(c => c[1] === 'audit: write failed');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatchObject({ event: 'user.registered', actorUserId: res.body.id, targetId: res.body.id });
    expect(rows()).toEqual([]);
  });

  it('rows are never changed: the table refuses an UPDATE', () => {
    audit(null, { event: 'auth.logout', actorUserId: 1, targetType: 'user', targetId: 1 });
    expect(() => getDb().prepare("UPDATE audit_log SET detail = 'x'").run()).toThrow(/never changed/);
    expect(rows()[0].detail).toBeNull();
  });

  it('keeps a detail to 200 characters, and stores no address without a request', () => {
    audit(null, { event: 'user.role_changed', detail: 'x'.repeat(500) });
    expect(rows()[0]).toMatchObject({ ip: null, actor_user_id: null, target_type: null, target_id: null });
    expect(rows()[0].detail).toHaveLength(200);
  });
});

describe('the shared key, through the full app', { timeout: 20_000 }, () => {
  it('a flagged user\'s key is refused on /api/trackers (mounted three times) once per request, then works after a change', async () => {
    const patId = Number(getDb().prepare(
      "INSERT INTO users (email, password_hash, display_name, role, is_active, must_change_password) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1, 1)",
    ).run().lastInsertRowid);
    process.env.PRICE_TRACKER_API_KEY = SECRET.sharedKey;
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(patId);
    const warn = vi.spyOn(logger, 'warn');
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const get = () => request(app).get('/api/trackers').set('X-API-Key', SECRET.sharedKey).set('X-Forwarded-For', nextIp());

    const first = await get();
    expect(first.status).toBe(403);
    expect(first.body.code).toBe('password_change_required');
    // A second request past the window: had the first run the middleware more
    // than once, the extra refusals would show as suppressed here.
    now += 10 * 60 * 1000;
    expect((await get()).status).toBe(403);
    const lines = warn.mock.calls.filter(c => c[1] === 'Shared API key refused: its user must change their password');
    expect(lines.map(c => c[0])).toEqual([{ userId: patId, suppressed: 0 }, { userId: patId, suppressed: 0 }]);
    expect(eventsOf()).toEqual(['api_key.shared_refused', 'api_key.shared_refused']);

    getDb().prepare('UPDATE users SET must_change_password = 0 WHERE id = ?').run(patId);
    expect((await get()).status).toBe(200);
  });
});

describe('GET /api/admin/audit', { timeout: 20_000 }, () => {
  async function adminAndUserCookies() {
    await request(app).post('/api/auth/register').set('X-Forwarded-For', nextIp()).send({
      email: 'admin@example.test', password: SECRET.adminPassword, display_name: 'Admin', setup_token: generateSetupToken(),
    });
    const adminCookie = cookiesOf(await login('admin@example.test', SECRET.adminPassword)).join('; ');
    const invite = await request(app).post('/api/admin/invites').set('Cookie', adminCookie).send({});
    await request(app).post('/api/auth/register').set('X-Forwarded-For', nextIp()).send({
      email: 'pat@example.test', password: SECRET.patPassword, display_name: 'Pat', invite_code: invite.body.code,
    });
    const userCookie = cookiesOf(await login('pat@example.test', SECRET.patPassword)).join('; ');
    return { adminCookie, userCookie };
  }

  it('is admin-only: 403 for a user, 401 for nobody', async () => {
    const { userCookie } = await adminAndUserCookies();
    expect((await request(app).get('/api/admin/audit').set('Cookie', userCookie)).status).toBe(403);
    expect((await request(app).get('/api/admin/audit')).status).toBe(401);
  });

  it('takes a session only: no API key reads it, an admin\'s own or the shared key mapped to an admin', async () => {
    const { adminCookie } = await adminAndUserCookies();
    const adminKey = await request(app).post('/api/settings/api-tokens').set('Cookie', adminCookie).send({ name: 'M' });
    expect(adminKey.status).toBe(201);
    // The same key does reach the other admin routes.
    expect((await request(app).get('/api/admin/users').set('X-API-Key', adminKey.body.token)).status).toBe(200);
    expect((await request(app).get('/api/admin/audit').set('X-API-Key', adminKey.body.token)).status).toBe(401);
    // A key sent with the admin's cookie is refused too (cookieOnly).
    expect((await request(app).get('/api/admin/audit').set('Cookie', adminCookie).set('X-API-Key', adminKey.body.token)).status).toBe(401);
    const adminId = (getDb().prepare("SELECT id FROM users WHERE email = 'admin@example.test'").get() as { id: number }).id;
    process.env.PRICE_TRACKER_API_KEY = SECRET.sharedKey;
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(adminId);
    expect((await request(app).get('/api/admin/users').set('X-API-Key', SECRET.sharedKey)).status).toBe(200);
    expect((await request(app).get('/api/admin/audit').set('X-API-Key', SECRET.sharedKey)).status).toBe(401);
    expect((await request(app).get('/api/admin/audit').set('Cookie', adminCookie)).status).toBe(200);
  });

  it('pages newest first and filters by event and by user (as actor or as target)', async () => {
    const { adminCookie } = await adminAndUserCookies();
    const get = (q: string) => request(app).get(`/api/admin/audit${q}`).set('Cookie', adminCookie);
    const all = await get('');
    expect(all.status).toBe(200);
    const ids = all.body.items.map((r: Row) => r.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(all.body.total).toBe(rows().length);

    // Later pages bring no total (no count over the table on every page).
    const page = await get('?limit=2&offset=1');
    expect(page.body.total).toBeNull();
    expect(page.body.items.map((r: Row) => r.id)).toEqual(ids.slice(1, 3));

    const logins = await get('?event=auth.login');
    expect(logins.body.items.map((r: Row) => r.event)).toEqual(['auth.login', 'auth.login']);
    expect(logins.body.total).toBe(2);

    const patId = (getDb().prepare("SELECT id FROM users WHERE email = 'pat@example.test'").get() as { id: number }).id;
    // A failed sign-in for Pat has no actor, but names Pat as its target.
    await login('pat@example.test', SECRET.wrongPassword);
    const pat = await get(`?user_id=${patId}`);
    expect(pat.body.items.map((r: Row) => r.event)).toEqual(['auth.login_failed', 'auth.login', 'invite.used', 'user.registered']);
    const both = await get(`?user_id=${patId}&event=auth.login_failed`);
    expect(both.body.total).toBe(1);
  });

  it('refuses a bad query, and has no way to change or delete a row', async () => {
    const { adminCookie } = await adminAndUserCookies();
    for (const q of ['?limit=0', '?limit=101', '?offset=-1', '?offset=1e20', '?offset=9007199254740993', '?event=auth.made_up', '?user_id=x', '?user_id=1e20']) {
      expect((await request(app).get(`/api/admin/audit${q}`).set('Cookie', adminCookie)).status).toBe(400);
    }
    const before = rows().length;
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await request(app)[method]('/api/admin/audit').set('Cookie', adminCookie).send({});
      expect(res.status === 404 || res.headers['content-type']?.startsWith('text/html')).toBe(true);
      const id1 = await request(app)[method]('/api/admin/audit/1').set('Cookie', adminCookie).send({});
      expect(id1.status === 404 || id1.headers['content-type']?.startsWith('text/html')).toBe(true);
    }
    expect(rows().length).toBe(before);
    // The largest offset it takes is answered, not a 500.
    const far = await request(app).get(`/api/admin/audit?offset=${Number.MAX_SAFE_INTEGER}`).set('Cookie', adminCookie);
    expect(far.status).toBe(200);
    expect(far.body).toEqual({ total: null, items: [] });
  });
});

describe('the admin page knows every event', () => {
  it("client/src/api.ts lists the same events, in the same order", () => {
    const text = readFileSync(resolve(import.meta.dirname, '../../../client/src/api.ts'), 'utf8');
    const block = /export const AUDIT_EVENTS = \[([\s\S]*?)\] as const;/.exec(text)![1];
    expect([...block.matchAll(/'([a-z_.]+)'/g)].map(m => m[1])).toEqual([...AUDIT_EVENTS]);
  });
});

describe('retention', () => {
  const add = (age: string) => getDb().prepare(
    `INSERT INTO audit_log (event, created_at) VALUES ('auth.logout', datetime('now', ?))`,
  ).run(age);

  it(`the nightly sweep deletes rows older than ${AUDIT_RETENTION_DAYS} days and keeps the rest`, async () => {
    expect(AUDIT_RETENTION_DAYS).toBe(365);
    add('-366 days');
    add('-364 days');
    add('-0 days');
    const info = vi.spyOn(logger, 'info');
    await runBackfillSweep();
    expect(rows()).toHaveLength(2);
    expect(info).toHaveBeenCalledWith({ pruned: 1, retentionDays: 365 }, 'nightly_audit_prune');
  });

  it('a failed prune is logged at error and the sweep still finishes', async () => {
    getDb().exec('DROP TABLE audit_log');
    const err = vi.spyOn(logger, 'error');
    await expect(runBackfillSweep()).resolves.toEqual({ attempted: 0 });
    expect(err.mock.calls.some(c => c[1] === 'nightly_audit_prune_failed')).toBe(true);
  });

  it('pruneAudit returns how many went', () => {
    add('-400 days');
    add('-1 days');
    expect(pruneAudit()).toBe(1);
    expect(listAudit({ limit: 10, offset: 0 }).total).toBe(1);
  });
});
