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
import {
  createTracker, setSetting, updateTracker, updateTrackerUrl, addTrackerUrl, getTrackerUrlById, getTrackerById,
} from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { sendDiscordPriceAlert } from '../notifications/discord.js';
import { logger } from '../logger.js';

/**
 * The AI gate. An AI-fallback price on a seller with no deterministic price
 * yet has nothing to be checked against, and page text can steer the model.
 * It must save nothing shared (price_history, the seller's last price and
 * availability, the tracker's price and lows) and act on nothing; only the
 * check is recorded as healthy. Once the seller has a deterministic price,
 * AI readings are stored and acted on like any other.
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

function mockScrape(price: number, strategy: string): void {
  vi.mocked(extractPrice).mockResolvedValueOnce({ price, currency: 'USD', strategy, finalUrl: ASIN_URL });
}

describe('the AI gate', () => {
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

  it('a gated AI read on a new seller stores nothing shared, and a later genuine low on another seller still alerts', async () => {
    // Round-2 probe: seller A has 100 days at $100.
    const t = createTracker({ name: 'Widget', url: ASIN_URL, user_id: userId });
    const a = primarySellerId(t.id);
    seedHistory(t.id, a, 100, null, 100);
    mockScrape(100, 'json-ld');
    await checkTrackerUrl(a);
    vi.mocked(sendDiscordPriceAlert).mockClear();
    const before = getTrackerById(t.id, userId)!;

    // New seller B: its first read is an AI "$0.50" (say, injected text).
    const b = addTrackerUrl(t.id, 'https://shop.example.com/widget').id;
    updateTrackerUrl(b, { consecutive_failures: 2, failure_kind: 'no_price', last_error: 'no price' });
    mockScrape(0.5, 'ai_fallback');
    await checkTrackerUrl(b);

    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(count('SELECT COUNT(*) AS n FROM price_history WHERE tracker_url_id = ?', b)).toBe(0);
    const sb = getTrackerUrlById(b)!;
    expect(sb.last_price).toBeNull();
    expect(sb.availability).not.toBe('in_stock');
    // The check itself is healthy.
    expect(sb.last_checked_at).not.toBeNull();
    expect(sb.consecutive_failures).toBe(0);
    expect(sb.failure_kind).toBeNull();
    expect(sb.last_error).toBeNull();
    // The tracker's price is unchanged by B.
    expect(getTrackerById(t.id, userId)!.last_price).toBe(before.last_price);
    expect(count('SELECT COUNT(*) AS n FROM price_history WHERE tracker_id = ? AND price < 1', t.id)).toBe(0);

    // A genuine record low on A still alerts.
    mockScrape(80, 'json-ld');
    await checkTrackerUrl(a);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(getTrackerById(t.id, userId)!.last_price).toBe(80);
  });

  it('a gated AI read on an out-of-stock seller does not eat the later restock alert', async () => {
    const t = createTracker({ name: 'Widget', url: ASIN_URL, user_id: userId });
    const s = primarySellerId(t.id);
    updateTrackerUrl(s, { availability: 'out_of_stock' });

    mockScrape(95, 'ai_fallback');
    await checkTrackerUrl(s);
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(getTrackerUrlById(s)!.availability).toBe('out_of_stock');

    mockScrape(95, 'json-ld');
    await checkTrackerUrl(s);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(getDb().prepare('SELECT alert_type FROM notifications WHERE tracker_id = ?').get(t.id))
      .toEqual({ alert_type: 'back_in_stock' });
  });

  it('a gated AI read neither alerts nor arms a purchase', async () => {
    const t = createTracker({ name: 'Widget', url: ASIN_URL, threshold_price: 100, user_id: userId });
    updateTracker(t.id, { buy_armed: 1, buy_quantity: 1 }, userId);
    const s = primarySellerId(t.id);
    mockScrape(0.5, 'ai_fallback');

    await checkTrackerUrl(s);

    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(count('SELECT COUNT(*) AS n FROM notifications WHERE tracker_id = ?', t.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM purchase_intents WHERE tracker_id = ?', t.id)).toBe(0);
  });

  it('once the seller has a deterministic price, an AI read is stored and acted on', async () => {
    const t = createTracker({ name: 'Widget', url: ASIN_URL, threshold_price: 100, user_id: userId });
    updateTracker(t.id, { buy_armed: 1, buy_quantity: 1 }, userId);
    const s = primarySellerId(t.id);
    seedHistory(t.id, s, 99, null, 5); // rows from before v23: source NULL = deterministic
    mockScrape(95, 'ai_fallback');

    await checkTrackerUrl(s);

    expect(count("SELECT COUNT(*) AS n FROM price_history WHERE tracker_url_id = ? AND source = 'ai_fallback'", s)).toBe(1);
    expect(getTrackerUrlById(s)!.last_price).toBe(95);
    // Armed trackers arm a purchase instead of a plain alert.
    expect(count('SELECT COUNT(*) AS n FROM purchase_intents WHERE tracker_id = ?', t.id)).toBe(1);
  });

  it("an AI read stores the store's currency, and logs when the model said another", async () => {
    const t = createTracker({ name: 'Widget', url: ASIN_URL, threshold_price: 10, user_id: userId });
    const s = primarySellerId(t.id);
    seedHistory(t.id, s, 99, null, 5);
    const warn = vi.spyOn(logger, 'warn');

    vi.mocked(extractPrice).mockResolvedValueOnce({ price: 95, currency: 'CAD', modelCurrency: 'CAD', strategy: 'ai_fallback', finalUrl: ASIN_URL });
    await checkTrackerUrl(s);
    expect(getDb().prepare("SELECT currency FROM price_history WHERE source = 'ai_fallback'").pluck().all()).toEqual(['USD']);
    const mismatch = warn.mock.calls.filter(c => String(c[1]).startsWith('ai_fallback_currency_mismatch'));
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0][0]).toEqual({ trackerId: t.id, trackerUrlId: s, storeCurrency: 'USD', modelCurrency: 'CAD' });

    // The model agreeing, the model giving no code, or a structured read, logs nothing.
    warn.mockClear();
    vi.mocked(extractPrice).mockResolvedValueOnce({ price: 94, currency: 'USD', modelCurrency: 'USD', strategy: 'ai_fallback', finalUrl: ASIN_URL });
    await checkTrackerUrl(s);
    vi.mocked(extractPrice).mockResolvedValueOnce({ price: 94, currency: 'USD', modelCurrency: null, strategy: 'ai_fallback', finalUrl: ASIN_URL });
    await checkTrackerUrl(s);
    vi.mocked(extractPrice).mockResolvedValueOnce({ price: 93, currency: 'EUR', strategy: 'json-ld', finalUrl: ASIN_URL });
    await checkTrackerUrl(s);
    expect(warn.mock.calls.filter(c => String(c[1]).startsWith('ai_fallback_currency_mismatch'))).toHaveLength(0);
    warn.mockRestore();
  });

  it('AI-only history does not open the gate', async () => {
    const t = createTracker({ name: 'Widget', url: ASIN_URL, user_id: userId });
    const s = primarySellerId(t.id);
    seedHistory(t.id, s, 95, 'ai_fallback', 3); // e.g. written before the gate existed
    mockScrape(90, 'ai_fallback');

    await checkTrackerUrl(s);

    expect(count('SELECT COUNT(*) AS n FROM price_history WHERE tracker_url_id = ?', s)).toBe(3);
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
  });
});
