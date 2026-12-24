import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';

// "Send a test" by email and by push: who it goes to, what it says, and the
// limits. Nothing is really sent. Made-up users only.
const { sendMail, sendPush } = vi.hoisted(() => ({ sendMail: vi.fn(), sendPush: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));
vi.mock('../notifications/web-push-send.js', () => ({ sendPush }));
vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn() } }));

import { config } from '../config.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { getSetting, getWebPushSubscriptionById, setSetting, upsertWebPushSubscription } from '../db/queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { TESTS_PER_SERVER_PER_HOUR, TESTS_PER_USER_PER_HOUR } from '../notifications/test-limits.js';
import { ADMIN_POLICY, PUBLIC_ONLY } from '../net/egress.js';
import settingsRoutes from './settings.js';
import webPushRoutes from './web-push.js';

let nextUser = 1; // the limits last for the whole file, so every test has its own users
function user(name = 'Dana'): number {
  const id = nextUser++;
  getDb().prepare(
    `INSERT INTO users (id, email, password_hash, display_name, role, is_active) VALUES (?, ?, 'h', ?, 'user', 1)`,
  ).run(id, `user${id}@household.example`, name);
  return id;
}
function as(userId: number, role = 'user') {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { user: object }).user = { userId, role }; next(); });
  app.use('/settings', settingsRoutes);
  app.use('/web-push', webPushRoutes);
  return request(app);
}
const email = (userId: number, recipient: unknown = 'dana@household.example') =>
  as(userId).post('/settings/test-email').send({ recipient });
const device = (userId: number) => upsertWebPushSubscription({
  user_id: userId, endpoint: `https://push.example.test/${randomBytes(6).toString('hex')}`,
  p256dh_key: 'P', auth_key: 'A', device_label: 'Phone', user_agent: null,
})!;
const push = (userId: number, id: number, role?: string) => as(userId, role).post(`/web-push/subscriptions/${id}/test`);

beforeEach(() => {
  vi.clearAllMocks();
  sendMail.mockResolvedValue({});
  sendPush.mockResolvedValue(undefined);
  Object.assign(config, { smtpHost: 'mail.example.test', smtpPort: 587, smtpUser: 'u', smtpPass: 'p', smtpFrom: 'alerts@example.test' });
  process.env.WEB_PUSH_VAPID_PUBLIC_KEY = 'pub';
  process.env.WEB_PUSH_VAPID_PRIVATE_KEY = 'priv';
  process.env.WEB_PUSH_SUBJECT = 'mailto:test@example.test';
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
});

describe('a test notification', () => {
  it("goes to the one device asked for, in fixed words, not to the user's others", async () => {
    const u = user('A Typed Name');
    const [phone] = [device(u), device(u)];
    const res = await push(u, phone);
    expect(res.body).toEqual({ success: true });
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendPush.mock.calls[0][0].endpoint).toBe(getWebPushSubscriptionById(phone)!.endpoint);
    const sent = JSON.parse(sendPush.mock.calls[0][1]);
    expect(sent).toMatchObject({ title: 'Price Tracker test', body: 'Notifications work on this device.', url: '/settings' });
    expect(JSON.stringify(sent)).not.toContain('Typed');
  });

  it("never to another user's device: 404, as for one that doesn't exist", async () => {
    const mine = user(), theirs = device(user());
    const other = await push(mine, theirs), none = await push(mine, 999999);
    expect([other.status, none.status]).toEqual([404, 404]);
    expect(other.body).toEqual(none.body);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('one that fails for now keeps the device on; one the browser dropped is removed; both are said', async () => {
    const u = user(), id = device(u);
    sendPush.mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode: 503 }));
    expect((await push(u, id)).body).toEqual({ success: false, error: 'The test could not be sent. Please try again later.' });
    expect(getWebPushSubscriptionById(id)).toBeTruthy();
    sendPush.mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode: 410 }));
    expect((await push(u, id)).body).toMatchObject({ success: false, error: expect.stringMatching(/Turn them on again/) });
    expect(getWebPushSubscriptionById(id)).toBeUndefined();
  });

  it("is sent under the user's own rules on where they may send, with a new tag each time", async () => {
    const u = user(), id = device(u);
    await push(u, id);
    await push(u, id, 'admin');
    expect(sendPush.mock.calls.map(c => c[2])).toEqual([PUBLIC_ONLY, ADMIN_POLICY]);
    const [a, b] = sendPush.mock.calls.map(c => JSON.parse(c[1]).tag);
    expect(a).not.toBe(b);
  });

  it('a server without push keys says so', async () => {
    delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
    const u = user();
    expect((await push(u, device(u))).body).toEqual({ success: false, error: "Browser notifications aren't set up on this server." });
    expect(sendPush).not.toHaveBeenCalled();
  });
});

describe('a test email', () => {
  it('holds only our own words, and a failed one leaves the saved address as it was', async () => {
    const u = user('A Typed Name');
    setSetting('email_recipient', 'old@household.example', u);
    sendMail.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'EENVELOPE', responseCode: 550 }));
    expect((await email(u, 'new@household.example')).body.success).toBe(false);
    expect((await email(u, 'new@household.example')).body.success).toBe(true);
    expect(getSetting('email_recipient', u)).toBe('old@household.example');
    const { to, subject, text, html } = sendMail.mock.calls[1][0];
    expect(to).toBe('new@household.example');
    expect(subject + text + html).not.toMatch(/Typed|household/);
  });
});

describe('an address with words of the user around it', () => {
  const WORDS = ['"Reset_your_password_at_https://evil.example"<dana@household.example>', 'Read_this<dana@household.example>',
    'dana@household.example(note)', 'group:dana@household.example;', 'x,dana@household.example', `${'a'.repeat(250)}@household.example`];

  it.each(WORDS)('%s: no test is sent to it, and it is not saved', async bad => {
    const u = user();
    expect((await email(u, bad)).status).toBe(400);
    expect(sendMail).not.toHaveBeenCalled();
    setSetting('email_recipient', 'old@household.example', u);
    expect((await as(u).put('/settings').send({ email_recipient: bad })).status).toBe(400);
    expect(getSetting('email_recipient', u)).toBe('old@household.example');
  });

  it.each(['dana+prices@household.example', "o'dana_1.x@mail.household.example"])('%s is an ordinary address', async good => {
    expect((await as(user()).put('/settings').send({ email_recipient: good })).body.email_recipient).toBe(good);
  });
});

// Last, in this order: they use up the whole server's hour.
describe.each([
  ['email', sendMail, (u: number, i: number) => email(u, `address${i}@household.example`)],
  ['push', sendPush, (u: number) => push(u, device(u))],
] as const)('the limits on %s tests', (_kind, sender, send) => {
  it('per user, whatever the address or device; then for the whole server', async () => {
    const already = 8; // at most this many were sent by the tests above
    const first = user();
    for (let i = 0; i < TESTS_PER_USER_PER_HOUR; i++) expect((await send(first, i)).status).toBe(200);
    for (let i = 0; i < 12; i++) {
      const refused = await send(first, 100 + i);
      expect(refused.status).toBe(429);
      expect(refused.body.error).toMatch(/Too many tests in the last hour/);
    }
    expect(sender).toHaveBeenCalledTimes(TESTS_PER_USER_PER_HOUR);

    // Refused ones didn't use up the server's: others still can, up to its limit.
    let sent = TESTS_PER_USER_PER_HOUR;
    let last;
    for (let i = 0, u = 0; i <= TESTS_PER_SERVER_PER_HOUR; i++) {
      if (i % TESTS_PER_USER_PER_HOUR === 0) u = user();
      last = await send(u, i);
      if (last.status !== 200) break;
      sent++;
    }
    expect(last!.status).toBe(429);
    expect(last!.body.error).toMatch(/can't be sent right now/);
    expect(sent).toBeLessThanOrEqual(TESTS_PER_SERVER_PER_HOUR);
    expect(sent).toBeGreaterThanOrEqual(TESTS_PER_SERVER_PER_HOUR - already);
    expect(sender).toHaveBeenCalledTimes(sent);
  });
});

describe('a mistyped address', () => {
  it("is refused before the limits: it doesn't use one up", async () => {
    // The server's hour is used up here, so a counted request would be a 429.
    const u = user();
    for (const bad of ['', 'nope', 'a b@household.example', 7]) expect((await email(u, bad)).status).toBe(400);
  });
});
