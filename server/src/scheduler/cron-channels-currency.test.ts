import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// Every channel of one alert gets the price's store's currency: each sender
// defaults to dollars, so a call that dropped it would still compile.
// Made-up stores, products and users only.
vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/ntfy.js', () => ({
  sendNtfyPriceAlert: vi.fn().mockResolvedValue(true),
  sendNtfyErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/webhook.js', () => ({
  sendGenericPriceAlert: vi.fn().mockResolvedValue(true),
  sendGenericErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/web-push.js', () => ({
  sendWebPushPriceAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/email-outbox.js', () => ({
  enqueueEmailAlert: vi.fn().mockReturnValue(true),
  flushEmailOutbox: vi.fn().mockResolvedValue(undefined),
  recoverEmailOutbox: vi.fn().mockResolvedValue(undefined),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, setSetting, upsertWebPushSubscription } from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { sendDiscordPriceAlert } from '../notifications/discord.js';
import { sendNtfyPriceAlert } from '../notifications/ntfy.js';
import { sendGenericPriceAlert } from '../notifications/webhook.js';
import { sendWebPushPriceAlert } from '../notifications/web-push.js';
import { enqueueEmailAlert } from '../notifications/email-outbox.js';

describe("every channel gets the alert's currency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it('a pound store: Discord, ntfy, webhook, web push and the queued email all in GBP', async () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('c@example.test', 'h', 'C', 'user', 1)`,
    ).run().lastInsertRowid);
    setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/made-up', userId);
    setSetting('ntfy_url', 'https://ntfy.example/made-up', userId);
    setSetting('generic_webhook_url', 'https://hooks.example/made-up', userId);
    setSetting('email_recipient', 'c@example.test', userId);
    upsertWebPushSubscription({ user_id: userId, endpoint: 'https://fcm.googleapis.com/fcm/send/MADEUP', p256dh_key: 'P', auth_key: 'A', device_label: null, user_agent: null });

    const url = 'https://www.amazon.co.uk/dp/B0MADEUP01';
    const t = createTracker({ name: 'Made-up kettle', url, threshold_price: 60, user_id: userId });
    const seller = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t.id) as { id: number }).id;
    // The page's own claim says dollars; the store decides.
    vi.mocked(extractPrice).mockResolvedValue({ price: 49.99, currency: 'USD', strategy: 'mock', finalUrl: url, title: null });

    await checkTrackerUrl(seller);

    expect(vi.mocked(sendDiscordPriceAlert).mock.calls[0][7]).toBe('GBP');
    expect(vi.mocked(sendNtfyPriceAlert).mock.calls[0][8]).toBe('GBP');
    expect(vi.mocked(sendGenericPriceAlert).mock.calls[0][7]).toBe('GBP');
    expect(vi.mocked(sendWebPushPriceAlert).mock.calls[0][7]).toBe('GBP');
    expect(vi.mocked(enqueueEmailAlert).mock.calls[0][0]).toMatchObject({ currency: 'GBP', price: 49.99 });
  });
});
