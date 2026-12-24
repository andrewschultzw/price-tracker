import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';

// Odd addresses on every way one gets in, and what happens to a saved one.
// Made-up people only; nothing is really sent.
const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { config } from '../config.js';
import { logger } from '../logger.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createTracker, getSetting, setSetting } from '../db/queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { sendResetEmail } from '../auth/reset-notify.js';
import { runInactivitySweep } from '../inactivity/sweep.js';
import { runDigestForUser } from '../digest/cron.js';
import { getEnabledChannels } from '../scheduler/cron.js';
import settingsRoutes from '../routes/settings.js';
import authRoutes from '../routes/auth.js';
import passwordResetRoutes from '../routes/password-reset.js';
import { EMAIL_BATCH_WINDOW_MS, enqueueEmailAlert, flushEmailOutbox } from './email-outbox.js';
import { sendEmailBasketAlert, sendEmailDigest, sendEmailErrorAlert, sendEmailPriceAlert, sendEmailPurchaseArm, testEmail } from './email.js';
import { tellOwnersOfRefusedAddress } from './alert-address.js';

const ODD = [
  '"Read_this"<dana@household.example>', 'Read_this<dana@household.example>', '<dana@household.example>', '"dana"@household.example',
  'dana@household.example(note)', '(note)dana@household.example', 'dana@[192.0.2.1].example', 'group:dana@household.example;',
  'x,dana@household.example', 'dana@household.example,evil@other.example', 'dana@evil@household.example', 'dana\\@household.example',
  '.dana@household.example', 'da\u0001na@household.example', `${'a'.repeat(250)}@household.example`, 'dana@household.example\r\nBcc:evil@other.example',
];
const OLD = 'Dana<dana@household.example>';
const HOUR = 60 * 60_000;
const T0 = Date.UTC(2026, 11, 14, 12);

function user(email: string, alerts?: string): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Dana', 'user', 1)`,
  ).run(email).lastInsertRowid);
  if (alerts) setSetting('email_recipient', alerts, id);
  return id;
}
function settingsAs(userId: number) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { user: object }).user = { userId, role: 'user' }; next(); });
  app.use('/settings', settingsRoutes);
  return request(app);
}
function publicApp() {
  const app = express();
  app.use(express.json());
  app.use('/auth', authRoutes);
  app.use('/reset', passwordResetRoutes);
  return request(app);
}
function queueAlert(userId: number) {
  const t = createTracker({ name: 'Widget', url: 'https://shop.example/1', threshold_price: 70, user_id: userId });
  const { id } = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t.id) as { id: number };
  enqueueEmailAlert({
    userId, trackerId: t.id, trackerUrlId: id, name: 'Widget', url: 'https://shop.example/1', price: 60, oldPrice: 80,
    thresholdPrice: 70, aiCommentary: null, confidence: null, condition: null, low: null,
  }, T0);
  return t;
}
const mailedTo = () => sendMail.mock.calls.map(c => c[0].to);
const logged = () => JSON.stringify([logger.info, logger.warn, logger.error].flatMap(f => vi.mocked(f).mock.calls), (_k, v) =>
  (v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v));

beforeEach(() => {
  vi.clearAllMocks();
  sendMail.mockReset();
  sendMail.mockResolvedValue({});
  Object.assign(config, { smtpHost: 'mail.example.test', smtpPort: 587, smtpUser: 'u', smtpPass: 'p', smtpFrom: 'alerts@example.test', publicUrl: 'https://prices.example.test' });
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
});
afterEach(() => _setDbForTesting(null));

describe.each(ODD)('%j never reaches the mail library', odd => {
  it('as a new alert address, or in a test email', async () => {
    const u = user('dana@household.example');
    expect((await settingsAs(u).put('/settings').send({ email_recipient: odd })).status).toBe(400);
    expect(getSetting('email_recipient', u)).toBeUndefined();
    expect((await settingsAs(u).post('/settings/test-email').send({ recipient: odd })).status).toBe(400);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('as a saved alert address: price alerts, queued ones, and the weekly summary', async () => {
    const u = user('dana@household.example', odd);
    setSetting('digest_always', 'true', u);
    expect(getEnabledChannels(u).email).toBeUndefined();
    queueAlert(u);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(await runDigestForUser(u, T0, { force: true })).toBe('no_channel');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('as the address of an account: signing up, asking for a reset, and mail to one that has it', async () => {
    expect((await publicApp().post('/auth/register').send({ email: odd, password: 'long enough', display_name: 'D', setup_token: 'x' })).status).toBe(400);
    expect((await publicApp().post('/reset/request').send({ email: odd })).status).toBe(400);
    const u = user(odd);
    getDb().prepare(`UPDATE users SET created_at = '2020-01-01 00:00:00', last_seen_at = '2020-01-01 00:00:00' WHERE id = ?`).run(u);
    await expect(sendResetEmail(odd, 'token', '2027-01-01T00:00:00')).rejects.toThrow('reset email not sent');
    expect(await runInactivitySweep(new Date(T0))).toMatchObject({ reminded: 0, failed: 1 });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('from any of the senders', async () => {
    const t = createTracker({ name: 'Widget', url: 'https://shop.example/1', threshold_price: 70, user_id: user('dana@household.example') });
    const project = { id: 1, name: 'P', target_total: 10 } as Parameters<typeof sendEmailBasketAlert>[0];
    const basket = { total: 5, currency: 'USD' } as Parameters<typeof sendEmailBasketAlert>[1];
    expect(await sendEmailPriceAlert(t, 60, odd)).toBe(false);
    expect(await sendEmailErrorAlert(t, 'e', odd, 'https://prices.example.test/1')).toBe(false);
    expect(await sendEmailBasketAlert(project, basket, [], odd)).toBe(false);
    expect(await sendEmailPurchaseArm('Widget', 5, 'https://prices.example.test/buy', odd, 't', 'p', 1)).toBe(false);
    expect(await sendEmailDigest(odd, 's', 't', 'h')).toBe(false);
    expect((await testEmail(odd)).ok).toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
    expect(logged()).not.toMatch(/household|evil/);
  });
});

it('the same ways in take an ordinary address', async () => {
  const good = 'dana@household.example';
  // Past the address check: refused for the made-up setup token, not the address.
  expect((await publicApp().post('/auth/register').send({ email: good, password: 'long enough', display_name: 'D', setup_token: 'x' })).status).toBe(403);
  expect((await publicApp().post('/reset/request').send({ email: good })).status).toBe(202);
  const u = user(good);
  expect((await settingsAs(u).put('/settings').send({ email_recipient: good })).status).toBe(200);
  expect(getEnabledChannels(u).email).toBe(good);
  queueAlert(u);
  await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
  expect(mailedTo()).toEqual([good]);
});

describe('a saved address that is refused', () => {
  it("doesn't hold up the owner's other channels, or other people's mail", async () => {
    const dana = user('dana@household.example', OLD);
    setSetting('ntfy_url', 'https://ntfy.example/dana', dana);
    const kim = user('kim@home.example', 'kim@home.example');
    queueAlert(dana);
    queueAlert(kim);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(mailedTo()).toEqual(['kim@home.example']);
    expect(getDb().prepare('SELECT user_id, last_error, attempts FROM email_outbox WHERE failed_at_ms IS NOT NULL').all())
      .toEqual([{ user_id: dana, last_error: 'email address refused', attempts: 0 }]);
    expect(getEnabledChannels(dana)).toMatchObject({ ntfy: 'https://ntfy.example/dana', email: undefined });
    expect(logged()).not.toContain('household');
  });

  it('its owner is told once, at the account address, without the refused one', async () => {
    const dana = user('dana.account@household.example', OLD);
    user('kim@home.example', 'kim@home.example');
    user('lee@home.example');
    await tellOwnersOfRefusedAddress();
    queueAlert(dana);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    await tellOwnersOfRefusedAddress();
    expect(mailedTo()).toEqual(['dana.account@household.example']);
    const { subject, text, html } = sendMail.mock.calls[0][0];
    expect(subject).toBe('Your Price Tracker alert emails are off');
    for (const body of [text, html]) {
      expect(body).toContain('https://prices.example.test/settings');
      expect(body).not.toContain('household');
    }
    expect(logged()).not.toContain('household');
  });

  it('two runs at once tell them once', async () => {
    user('dana@household.example', OLD);
    await Promise.all([tellOwnersOfRefusedAddress(), tellOwnersOfRefusedAddress()]);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("a message that couldn't be sent is tried again another night, not at every start, and doesn't stop the next owner's", async () => {
    user('dana@household.example', OLD);
    user('kim@home.example', '<kim@home.example>');
    sendMail.mockRejectedValueOnce(Object.assign(new Error('550 no such user dana@household.example'),
      { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO', rejected: ['dana@household.example'] }));
    await tellOwnersOfRefusedAddress(T0);
    expect(mailedTo()).toEqual(['dana@household.example', 'kim@home.example']);
    expect(logged()).not.toMatch(/household|home\.example/);
    await tellOwnersOfRefusedAddress(T0 + HOUR);
    expect(sendMail).toHaveBeenCalledTimes(2);
    await tellOwnersOfRefusedAddress(T0 + 24 * HOUR);
    await tellOwnersOfRefusedAddress(T0 + 48 * HOUR);
    expect(mailedTo().slice(2)).toEqual(['dana@household.example']);
  });

  it('a server that stops in the middle of the send tells them another night', async () => {
    user('dana@household.example', OLD);
    sendMail.mockReturnValueOnce(new Promise(() => undefined)); // never answers: the process is gone
    void tellOwnersOfRefusedAddress(T0);
    expect(sendMail).toHaveBeenCalledTimes(1);
    await tellOwnersOfRefusedAddress(T0 + 24 * HOUR);
    await tellOwnersOfRefusedAddress(T0 + 48 * HOUR);
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('nobody who is paused or deactivated is told; a paused one is once they are back', async () => {
    const paused = user('dana@household.example', OLD);
    const off = user('kim@home.example', '<kim@home.example>');
    getDb().prepare(`UPDATE users SET paused_at = '2026-12-01 00:00:00' WHERE id = ?`).run(paused);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(off);
    await tellOwnersOfRefusedAddress();
    expect(sendMail).not.toHaveBeenCalled();
    getDb().prepare('UPDATE users SET paused_at = NULL WHERE id = ?').run(paused);
    await tellOwnersOfRefusedAddress();
    expect(mailedTo()).toEqual(['dana@household.example']);
  });

  it('settings say so until it is changed', async () => {
    const dana = user('dana@household.example', OLD);
    expect((await settingsAs(dana).get('/settings')).body).toMatchObject({ email_recipient: OLD, email_recipient_refused: 'true' });
    const saved = await settingsAs(dana).put('/settings').send({ email_recipient: 'dana@household.example' });
    expect(saved.body).not.toHaveProperty('email_recipient_refused');
    expect((await settingsAs(dana).get('/settings')).body).not.toHaveProperty('email_recipient_refused');
    expect(getEnabledChannels(dana).email).toBe('dana@household.example');
  });
});

it('a failed send leaves the address out of the log and the queue', async () => {
  const dana = user('dana@household.example', 'dana@household.example');
  const t = queueAlert(dana);
  sendMail.mockRejectedValue(Object.assign(new Error('all recipients were rejected: 550 no such user dana@household.example'),
    { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO', rejected: ['dana@household.example'] }));
  await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
  await sendEmailErrorAlert(t, 'e', 'dana@household.example', 'https://prices.example.test/1');
  await sendEmailDigest('dana@household.example', 's', 't', 'h');
  expect(getDb().prepare('SELECT last_error, attempts FROM email_outbox').all()).toEqual([{ last_error: 'EENVELOPE 550 RCPT TO', attempts: 1 }]);
  expect(logged()).toContain('EENVELOPE');
  expect(logged()).not.toContain('household');
});
