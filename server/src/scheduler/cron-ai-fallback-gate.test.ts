import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn(),
}));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, setSetting, updateTracker, getTrackerUrlById } from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { sendDiscordPriceAlert } from '../notifications/discord.js';

/**
 * An AI-fallback price on a seller with no deterministic price yet has
 * nothing to be checked against (the plausibility guard needs history), and
 * page text can steer the model. It is stored and shown, but must not alert,
 * arm a purchase or fire anything on its own.
 */

const ASIN_URL = 'https://www.amazon.com/dp/B0FAKE1234';

function primarySellerId(trackerId: number): number {
  return (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0')
    .get(trackerId) as { id: number }).id;
}

function seedHistory(trackerId: number, sellerId: number, price: number, source: string | null, days: number): void {
  const stmt = getDb().prepare(
    `INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, scraped_at)
     VALUES (?, ?, ?, 'USD', ?, datetime('now', ?))`,
  );
  for (let i = 1; i <= days; i++) stmt.run(trackerId, sellerId, price, source, `-${i} days`);
}

const count = (sql: string, id: number): number => (getDb().prepare(sql).get(id) as { n: number }).n;

describe('AI-fallback readings without a deterministic baseline', () => {
  let userId: number;

  beforeEach(() => {
    vi.clearAllMocks();
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active)
       VALUES ('g@example.com', 'h', 'G', 'user', 1)`,
    ).run().lastInsertRowid);
    setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/fake', userId);
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  function makeTracker(): { id: number; sellerId: number } {
    const t = createTracker({ name: 'Widget', url: ASIN_URL, threshold_price: 100, user_id: userId });
    updateTracker(t.id, { buy_armed: 1, buy_quantity: 1 }, userId);
    return { id: t.id, sellerId: primarySellerId(t.id) };
  }

  function mockScrape(price: number, strategy: string): void {
    vi.mocked(extractPrice).mockResolvedValue({ price, currency: 'USD', strategy, finalUrl: ASIN_URL });
  }

  it('stores a below-threshold AI price on a new seller but neither alerts nor arms', async () => {
    const { id, sellerId } = makeTracker();
    mockScrape(0.5, 'ai_fallback');

    await checkTrackerUrl(sellerId);

    expect(getTrackerUrlById(sellerId)!.last_price).toBe(0.5);
    expect(count("SELECT COUNT(*) AS n FROM price_history WHERE tracker_url_id = ? AND source = 'ai_fallback'", sellerId)).toBe(1);
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(count('SELECT COUNT(*) AS n FROM notifications WHERE tracker_id = ?', id)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM purchase_intents WHERE tracker_id = ?', id)).toBe(0);
  });

  it('still does not act when the seller has only AI readings so far', async () => {
    const { id, sellerId } = makeTracker();
    seedHistory(id, sellerId, 95, 'ai_fallback', 3);
    mockScrape(90, 'ai_fallback');

    await checkTrackerUrl(sellerId);

    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(count('SELECT COUNT(*) AS n FROM purchase_intents WHERE tracker_id = ?', id)).toBe(0);
  });

  it('acts on an AI price once the seller has a deterministic price', async () => {
    const { id, sellerId } = makeTracker();
    seedHistory(id, sellerId, 99, null, 5); // pre-v23 rows: source NULL = deterministic
    mockScrape(95, 'ai_fallback');

    await checkTrackerUrl(sellerId);

    // Armed trackers arm a purchase instead of a plain alert.
    expect(count('SELECT COUNT(*) AS n FROM purchase_intents WHERE tracker_id = ?', id)).toBe(1);
  });

  it('a deterministic price on a new seller acts as before', async () => {
    const { id, sellerId } = makeTracker();
    updateTracker(id, { buy_armed: 0 }, userId);
    mockScrape(95, 'json-ld');

    await checkTrackerUrl(sellerId);

    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
  });
});
