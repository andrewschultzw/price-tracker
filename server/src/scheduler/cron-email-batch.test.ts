import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// Kyle's case end to end: one product on two sites, both drop below
// target a minute apart. Discord (an instant channel) still fires per
// seller; email goes through the real outbox and arrives as ONE message.

const sent: any[] = [];
vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({
      sendMail: vi.fn((opts: any) => {
        sent.push(opts);
        return Promise.resolve({ messageId: 'x' });
      }),
    })),
  },
}));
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
    isEmailConfigured: () => true,
  };
});
vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn(),
}));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../ai/generators.js', () => ({
  computeSignalsAndVerdictForTracker: vi.fn().mockResolvedValue(null),
  generateAlertCopy: vi.fn().mockResolvedValue(null),
  generateVerdictForTracker: vi.fn(),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, addTrackerUrl, setSetting } from '../db/queries.js';
import { checkTrackerUrl, tick } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { sendDiscordPriceAlert } from '../notifications/discord.js';
import { resetEmailTransportForTesting } from '../notifications/email.js';
import { flushEmailOutbox, EMAIL_BATCH_WINDOW_MS } from '../notifications/email-outbox.js';

function countNotifications(channel: string): number {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM notifications WHERE channel = ?').get(channel) as { c: number }).c;
}

describe('cron.ts email batching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent.length = 0;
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

  it('two sellers of one product alerting a minute apart -> one email, per-seller Discord', async () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('u@example.com', 'h', 'U', 'user', 1)`,
    ).run().lastInsertRowid);
    setSetting('email_recipient', 'shopper@example.com', userId);
    setSetting('discord_webhook_url', 'https://discord.example/hook', userId);

    const tracker = createTracker({
      name: 'Acme Widget Clamp 2-Pack',
      url: 'https://shop-one.example/item/1',
      threshold_price: 70,
      user_id: userId,
    });
    const sellerA = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0')
      .get(tracker.id) as { id: number }).id;
    const sellerB = addTrackerUrl(tracker.id, 'https://shop-two.example/p/9').id;
    // Both sellers were at $80 before the drop.
    getDb().prepare('UPDATE tracker_urls SET last_price = 80 WHERE tracker_id = ?').run(tracker.id);

    vi.mocked(extractPrice).mockResolvedValueOnce({
      price: 63.99, currency: 'USD', strategy: 'mock', finalUrl: 'https://shop-one.example/item/1',
    });
    await checkTrackerUrl(sellerA);
    vi.mocked(extractPrice).mockResolvedValueOnce({
      price: 64.5, currency: 'USD', strategy: 'mock', finalUrl: 'https://shop-two.example/p/9',
    });
    await checkTrackerUrl(sellerB);

    // Instant channel: one ping per seller, as before.
    expect(vi.mocked(sendDiscordPriceAlert)).toHaveBeenCalledTimes(2);
    // Email: recorded per seller (cooldown + history), but nothing sent yet.
    expect(countNotifications('email')).toBe(2);
    expect(sent).toHaveLength(0);

    // Age the queued alerts past the window; the scheduler tick flushes them.
    getDb().prepare('UPDATE email_outbox SET created_at_ms = created_at_ms - ?').run(EMAIL_BATCH_WINDOW_MS);
    tick();
    await flushEmailOutbox();

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('shopper@example.com');
    expect(sent[0].subject).toBe('Price drop: Acme Widget Clamp 2-Pack at 2 sites, from $63.99');
    expect(sent[0].text).toContain('shop-one.example: $63.99 (was $80.00)');
    expect(sent[0].text).toContain('shop-two.example: $64.50 (was $80.00)');
  });

  it('cooldown still stops a repeat email alert from being queued', async () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('u@example.com', 'h', 'U', 'user', 1)`,
    ).run().lastInsertRowid);
    setSetting('email_recipient', 'shopper@example.com', userId);
    const tracker = createTracker({
      name: 'Acme Widget', url: 'https://shop-one.example/item/1', threshold_price: 70, user_id: userId,
    });
    const seller = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?')
      .get(tracker.id) as { id: number }).id;
    vi.mocked(extractPrice).mockResolvedValue({
      price: 60, currency: 'USD', strategy: 'mock', finalUrl: 'https://shop-one.example/item/1',
    });
    await checkTrackerUrl(seller);
    await checkTrackerUrl(seller);
    const queued = (getDb().prepare('SELECT COUNT(*) AS c FROM email_outbox').get() as { c: number }).c;
    expect(queued).toBe(1);
    expect(countNotifications('email')).toBe(1);
  });
});
