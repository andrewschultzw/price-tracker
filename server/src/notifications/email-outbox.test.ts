import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// Controllable SMTP: every call is recorded; sendImpl decides the outcome.
const sent: any[] = [];
let sendImpl: (opts: any) => Promise<unknown> = async () => ({ messageId: 'x' });
vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({
      sendMail: vi.fn((opts: any) => {
        sent.push(opts);
        return sendImpl(opts);
      }),
    })),
  },
}));

const emailConfigured = { value: true };
vi.mock('../config.js', async (orig) => {
  const real = (await orig()) as any;
  return {
    ...real,
    config: {
      ...real.config,
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpUser: 'sender@example.com',
      smtpPass: 'app-pass',
      smtpFrom: 'Price Tracker <alerts@example.com>',
    },
    isEmailConfigured: () => emailConfigured.value,
  };
});
vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import * as queries from '../db/queries.js';
import { createTracker, addTrackerUrl, setSetting, deleteTracker } from '../db/queries.js';
import { resetEmailTransportForTesting, buildPriceAlertEmail } from './email.js';
import {
  enqueueEmailAlert,
  flushEmailOutbox,
  recoverEmailOutbox,
  waitForEmailOutboxIdle,
  EMAIL_BATCH_WINDOW_MS,
  EMAIL_MAX_ATTEMPTS,
  type EnqueueEmailAlertInput,
} from './email-outbox.js';

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);

function seedUser(email: string, recipient: string | null): number {
  const r = getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'U', 'user', 1)`,
  ).run(email);
  const id = Number(r.lastInsertRowid);
  if (recipient) setSetting('email_recipient', recipient, id);
  return id;
}

function seedProduct(userId: number, name = 'Acme Widget Clamp 2-Pack') {
  const tracker = createTracker({
    name,
    url: 'https://shop-one.example/item/1',
    threshold_price: 70,
    user_id: userId,
  });
  const first = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0')
    .get(tracker.id) as { id: number };
  const second = addTrackerUrl(tracker.id, 'https://shop-two.example/p/9');
  return { tracker, sellerA: first.id, sellerB: second.id };
}

function input(
  userId: number,
  trackerId: number,
  trackerUrlId: number,
  overrides: Partial<EnqueueEmailAlertInput> = {},
): EnqueueEmailAlertInput {
  return {
    userId,
    trackerId,
    trackerUrlId,
    name: 'Acme Widget Clamp 2-Pack @ shop-one.example',
    url: 'https://shop-one.example/item/1',
    price: 63.99,
    oldPrice: 79.99,
    thresholdPrice: 70,
    aiCommentary: null,
    confidence: { level: 'MEDIUM', reasons: ['Below 90-day average'] },
    condition: null,
    low: null,
    ...overrides,
  };
}

function rows() {
  return getDb().prepare('SELECT * FROM email_outbox ORDER BY id').all() as any[];
}

describe('email outbox', () => {
  beforeEach(() => {
    sent.length = 0;
    sendImpl = async () => ({ messageId: 'x' });
    emailConfigured.value = true;
    resetEmailTransportForTesting();
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it('enqueue does not send; nothing goes out before the window closes', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    expect(enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0)).toBe(true);
    expect(sent).toHaveLength(0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS - 1);
    expect(sent).toHaveLength(0);
    expect(rows()[0].sent_at_ms).toBeNull();
  });

  it('two sites of one product a minute apart -> one combined email', async () => {
    const u = seedUser('a@example.com', 'kyle@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerB, {
      name: 'Acme Widget Clamp 2-Pack @ shop-two.example',
      url: 'https://shop-two.example/p/9',
      price: 64.5,
      oldPrice: 80,
    }), T0 + 60_000);

    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('kyle@example.com');
    expect(sent[0].subject).toBe('[Good Deal] Price drop: Acme Widget Clamp 2-Pack at 2 sites, from $63.99');
    expect(sent[0].text).toContain('shop-one.example');
    expect(sent[0].text).toContain('shop-two.example');
    expect(sent[0].messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/);
    expect(rows().every(r => r.sent_at_ms !== null)).toBe(true);

    // Nothing left: a later flush sends nothing more.
    await flushEmailOutbox(T0 + 10 * EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
  });

  it("keeps each queued alert's currency, single or combined", async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { currency: 'GBP' }), T0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent[0].subject).toContain('£63.99');
    expect(sent[0].text).not.toContain('$');

    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { currency: 'GBP' }), T0 + 10 * EMAIL_BATCH_WINDOW_MS);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerB, {
      url: 'https://shop-two.example/p/9', price: 64.5, currency: 'EUR',
    }), T0 + 10 * EMAIL_BATCH_WINDOW_MS);
    await flushEmailOutbox(T0 + 11 * EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain('£63.99');
    expect(sent[1].text).toContain('€64.50');
    expect(sent[1].text).not.toContain('$');
  });

  it('a row queued before currencies were stored goes by its link\'s store', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { url: 'https://www.amazon.co.uk/dp/B0MADEUP01' }), T0);
    // As an older build wrote it: no currency in the payload.
    const row = getDb().prepare('SELECT id, payload FROM email_outbox').get() as { id: number; payload: string };
    const payload = JSON.parse(row.payload);
    delete payload.currency;
    getDb().prepare('UPDATE email_outbox SET payload = ? WHERE id = ?').run(JSON.stringify(payload), row.id);

    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent[0].subject).toContain('£63.99');
  });

  it('a held alert stays marked through the queue, single or combined', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { held: true }), T0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent[0].subject).toBe('Check first: Acme Widget Clamp 2-Pack @ shop-one.example is $63.99');

    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { held: true }), T0 + 10 * EMAIL_BATCH_WINDOW_MS);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerB, { url: 'https://shop-two.example/p/9', price: 64.5 }),
      T0 + 10 * EMAIL_BATCH_WINDOW_MS);
    await flushEmailOutbox(T0 + 11 * EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain('shop-one.example: $63.99 (was $79.99) [check the page]');
    expect(sent[1].text).toContain('shop-two.example: $64.50 (was $79.99) [Good Deal]');
  });

  it('a row queued before held reads were marked goes out unmarked', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { held: true }), T0);
    // As an older build wrote it: no held flag in the payload.
    const row = getDb().prepare('SELECT id, payload FROM email_outbox').get() as { id: number; payload: string };
    const payload = JSON.parse(row.payload);
    delete payload.held;
    getDb().prepare('UPDATE email_outbox SET payload = ? WHERE id = ?').run(JSON.stringify(payload), row.id);

    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent[0].subject).toBe('[Good Deal] Price drop: Acme Widget Clamp 2-Pack @ shop-one.example is $63.99');
  });

  it('a single alert is sent exactly as today\'s per-seller email', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    const i = input(u, p.tracker.id, p.sellerA, { aiCommentary: 'Nice drop.' });
    enqueueEmailAlert(i, T0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    const expected = buildPriceAlertEmail(
      { name: i.name, url: i.url, threshold_price: i.thresholdPrice },
      i.price, i.aiCommentary, i.confidence, i.condition, i.low,
    )!;
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe(expected.subject);
    expect(sent[0].subject).toBe('[Good Deal] Price drop: Acme Widget Clamp 2-Pack @ shop-one.example is $63.99');
    expect(sent[0].text).toBe(expected.text);
    expect(sent[0].html).toBe(expected.html);
  });

  it('the same seller twice in one window keeps only the latest alert', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { price: 65 }), T0);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { price: 62 }), T0 + 30_000);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain('is $62.00');
    expect(rows().every(r => r.sent_at_ms !== null)).toBe(true);
  });

  it('different users get separate emails', async () => {
    const u1 = seedUser('a@example.com', 'one@example.com');
    const u2 = seedUser('b@example.com', 'two@example.com');
    const p1 = seedProduct(u1);
    const p2 = seedProduct(u2);
    enqueueEmailAlert(input(u1, p1.tracker.id, p1.sellerA), T0);
    enqueueEmailAlert(input(u2, p2.tracker.id, p2.sellerA), T0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent.map(m => m.to).sort()).toEqual(['one@example.com', 'two@example.com']);
  });

  it('the window runs from the oldest pending alert, and later alerts ride along', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerB, { url: 'https://shop-two.example/p/9' }), T0 + EMAIL_BATCH_WINDOW_MS - 1000);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain('at 2 sites');
  });

  it('SMTP failure releases the batch and retries on the next flush', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    sendImpl = async () => { throw new Error('421 try again later'); };
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
    let r = rows()[0];
    expect(r.sent_at_ms).toBeNull();
    expect(r.batch_id).toBeNull();
    expect(r.attempts).toBe(1);
    expect(r.last_error).toContain('421');

    // Backoff: not retried before a minute has passed...
    sendImpl = async () => ({ messageId: 'x' });
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS + 59_000);
    expect(sent).toHaveLength(1);
    // ...and retried after.
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS + 60_000);
    expect(sent).toHaveLength(2);
    r = rows()[0];
    expect(r.sent_at_ms).not.toBeNull();
  });

  it(`gives up after ${EMAIL_MAX_ATTEMPTS} failed attempts`, async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    sendImpl = async () => { throw new Error('535 auth failed'); };
    // Step an hour each time so every retry's backoff has passed.
    for (let i = 0; i < EMAIL_MAX_ATTEMPTS + 3; i++) {
      await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS + i * 3_600_000);
    }
    expect(sent).toHaveLength(EMAIL_MAX_ATTEMPTS);
    const r = rows()[0];
    expect(r.failed_at_ms).not.toBeNull();
    expect(r.sent_at_ms).toBeNull();
  });

  it('a new alert does not inherit an older alert\'s used-up attempts', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerB, { url: 'https://shop-two.example/p/9' }), T0);
    // Seller A's alert has already failed 4 times; B's is fresh.
    getDb().prepare('UPDATE email_outbox SET attempts = ? WHERE tracker_url_id = ?').run(EMAIL_MAX_ATTEMPTS - 1, p.sellerA);
    sendImpl = async () => { throw new Error('421 busy'); };
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    const [a, b] = rows();
    expect(a.failed_at_ms).not.toBeNull();
    expect(b.failed_at_ms).toBeNull();
    expect(b.attempts).toBe(1);
    expect(b.batch_id).toBeNull();
  });

  it('a backing-off alert is not pulled into a batch early by a newer one', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerB, {
      name: 'Acme Widget Clamp 2-Pack @ shop-two.example',
      url: 'https://shop-two.example/p/9',
    }), T0);
    const later = T0 + EMAIL_BATCH_WINDOW_MS;
    getDb().prepare('UPDATE email_outbox SET not_before_ms = ? WHERE tracker_url_id = ?').run(later + 600_000, p.sellerA);
    await flushEmailOutbox(later);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain('shop-two.example');
    expect(rows()[0].sent_at_ms).toBeNull();
    expect(rows()[0].batch_id).toBeNull();
  });

  it('an error before sending releases the batch, and other users still get theirs', async () => {
    const u1 = seedUser('a@example.com', 'one@example.com');
    const u2 = seedUser('b@example.com', 'two@example.com');
    const p1 = seedProduct(u1);
    const p2 = seedProduct(u2);
    enqueueEmailAlert(input(u1, p1.tracker.id, p1.sellerA), T0);
    enqueueEmailAlert(input(u2, p2.tracker.id, p2.sellerA), T0);
    const spy = vi.spyOn(queries, 'getSetting').mockImplementationOnce(() => { throw new Error('database is locked'); });
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    spy.mockRestore();
    expect(sent.map(m => m.to)).toEqual(['two@example.com']);
    const r1 = rows().find(r => r.user_id === u1);
    expect(r1.batch_id).toBeNull();
    expect(r1.attempts).toBe(1);
    expect(r1.last_error).toContain('locked');

    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS + 60_000);
    expect(sent.map(m => m.to)).toEqual(['two@example.com', 'one@example.com']);
  });

  it('delivered but not marked sent: stays claimed and recovery re-sends with the same Message-ID', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    getDb().exec(`CREATE TRIGGER no_mark BEFORE UPDATE OF sent_at_ms ON email_outbox
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
    const claimed = rows()[0];
    expect(claimed.batch_id).not.toBeNull();
    expect(claimed.sent_at_ms).toBeNull();
    // Not re-sent by later ticks...
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS + 3_600_000);
    expect(sent).toHaveLength(1);
    // ...only by startup recovery, under the same Message-ID.
    getDb().exec('DROP TRIGGER no_mark');
    await recoverEmailOutbox();
    expect(sent).toHaveLength(2);
    expect(sent[1].messageId).toBe(sent[0].messageId);
    expect(rows()[0].sent_at_ms).not.toBeNull();
  });

  it('deletes sent and failed rows after 30 days, keeps recent ones', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(rows()).toHaveLength(1);
    await flushEmailOutbox(T0 + 29 * 86_400_000);
    expect(rows()).toHaveLength(1);
    await flushEmailOutbox(T0 + 31 * 86_400_000);
    expect(rows()).toHaveLength(0);
  });

  it('waitForEmailOutboxIdle waits for a send in progress', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    let release!: () => void;
    sendImpl = () => new Promise(res => { release = () => res({ messageId: 'x' }); });
    void flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    await new Promise(r => setTimeout(r, 0));
    let idle = false;
    const waiting = waitForEmailOutboxIdle(5_000).then(() => { idle = true; });
    await new Promise(r => setTimeout(r, 10));
    expect(idle).toBe(false);
    release();
    await waiting;
    expect(rows()[0].sent_at_ms).not.toBeNull();
  });

  it('overlapping flushes send a batch once', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    let release!: () => void;
    sendImpl = () => new Promise(res => { release = () => res({ messageId: 'x' }); });
    const first = flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    const second = flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS + 60_000);
    await new Promise(r => setTimeout(r, 0));
    release();
    await Promise.all([first, second]);
    expect(sent).toHaveLength(1);
  });

  it('startup recovery re-sends a batch claimed before a crash, with the same Message-ID', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerB, { url: 'https://shop-two.example/p/9' }), T0);
    // Simulate a crash after the claim: the rows are claimed, never marked sent.
    getDb().prepare(`UPDATE email_outbox SET batch_id = 'crashed-batch', claimed_at_ms = ?`).run(T0 + EMAIL_BATCH_WINDOW_MS);

    // A normal flush leaves another process's (or a dead process's) claim alone.
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS + 60_000);
    expect(sent).toHaveLength(0);

    await recoverEmailOutbox();
    expect(sent).toHaveLength(1);
    expect(sent[0].messageId).toBe('<crashed-batch@example.com>');
    expect(sent[0].subject).toContain('at 2 sites');
    expect(rows().every(r => r.sent_at_ms !== null)).toBe(true);
  });

  it('a user who removed their email address: rows are dropped, nothing sent', async () => {
    const u = seedUser('a@example.com', null);
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(0);
    expect(rows()[0].failed_at_ms).not.toBeNull();
    expect(rows()[0].last_error).toBe('no email recipient');
  });

  it('alerts queued before their owner was paused or deactivated are dropped; others still go', async () => {
    const paused = seedUser('p@example.com', 'p@example.com');
    const off = seedUser('o@example.com', 'o@example.com');
    const ok = seedUser('k@example.com', 'k@example.com');
    for (const u of [paused, off, ok]) {
      const p = seedProduct(u);
      enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    }
    getDb().prepare(`UPDATE users SET paused_at = '2026-12-14 12:01:00', paused_reason = 'link' WHERE id = ?`).run(paused);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(off);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('k@example.com');
    const byUser = new Map(rows().map(r => [r.user_id, r]));
    expect(byUser.get(paused)).toMatchObject({ last_error: 'owner paused', failed_at_ms: T0 + EMAIL_BATCH_WINDOW_MS });
    expect(byUser.get(off)).toMatchObject({ last_error: 'owner deactivated', failed_at_ms: T0 + EMAIL_BATCH_WINDOW_MS });
    expect(byUser.get(ok)!.sent_at_ms).not.toBeNull();
  });

  it('deleting the tracker removes its queued alerts', async () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0);
    deleteTracker(p.tracker.id, u);
    expect(rows()).toHaveLength(0);
    await flushEmailOutbox(T0 + EMAIL_BATCH_WINDOW_MS);
    expect(sent).toHaveLength(0);
  });

  it('enqueue refuses when email is not configured on the server', () => {
    emailConfigured.value = false;
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    expect(enqueueEmailAlert(input(u, p.tracker.id, p.sellerA), T0)).toBe(false);
    expect(rows()).toHaveLength(0);
  });

  it('enqueue refuses an alert with neither a target nor a record-low/stock reason', () => {
    const u = seedUser('a@example.com', 'a@example.com');
    const p = seedProduct(u);
    expect(enqueueEmailAlert(input(u, p.tracker.id, p.sellerA, { thresholdPrice: null }), T0)).toBe(false);
    expect(rows()).toHaveLength(0);
  });
});
