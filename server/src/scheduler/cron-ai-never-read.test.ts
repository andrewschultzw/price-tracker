import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// The real extractor, AI fallback and scheduler run; only the page fetch and
// the model call are mocked.
vi.mock('../scraper/browser.js', () => ({
  fetchPageContent: vi.fn(),
}));
vi.mock('../ai/client.js', async importOriginal => {
  const real = await importOriginal<typeof import('../ai/client.js')>();
  return { ...real, callClaude: vi.fn(), callClaudeJson: vi.fn() };
});

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, getTrackerUrlById, updateTrackerUrl } from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { fetchPageContent } from '../scraper/browser.js';
import { callClaudeJson } from '../ai/client.js';
import { config } from '../config.js';

/**
 * The AI fallback never rescues a seller that has never been read
 * deterministically: for such a seller it doesn't call the model or spend
 * the cap, and the read fails as no_price exactly as it did before the
 * fallback existed (counting toward dormant, its cause shown in Errors).
 */

const URL = 'https://www.amazon.com/dp/B0FAKE1234';
// Every deterministic strategy fails on this page (Amazon skips the
// page-wide regex); only the model could find the price.
const NO_PRICE_HTML = '<html><body><main><h1>Widget</h1><b>$12.34 today</b></main></body></html>';

describe('AI fallback on a never-read seller', () => {
  const savedEnv = { ...process.env };
  let sellerId: number;

  beforeEach(() => {
    vi.clearAllMocks();
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    process.env.AI_ENABLED = 'true';
    process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
    vi.mocked(fetchPageContent).mockResolvedValue({ html: NO_PRICE_HTML, finalUrl: URL });
    vi.mocked(callClaudeJson).mockResolvedValue({
      data: { price: '$12.34', currency: 'USD', in_stock: true, page_kind: 'product' },
      inputTokens: 900, outputTokens: 30, cachedTokens: 0, latencyMs: 400,
    });
    const userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active)
       VALUES ('n@example.com', 'h', 'N', 'user', 1)`,
    ).run().lastInsertRowid);
    const t = createTracker({ name: 'Widget', url: URL, user_id: userId });
    sellerId = (db.prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t.id) as { id: number }).id;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    _setDbForTesting(null);
    resetCrypto();
  });

  it('two failing ticks: no model call, no cap used, no_price, the failure count goes up', async () => {
    await checkTrackerUrl(sellerId);
    await checkTrackerUrl(sellerId);

    expect(vi.mocked(fetchPageContent)).toHaveBeenCalled();
    expect(vi.mocked(callClaudeJson)).not.toHaveBeenCalled();
    const s = getTrackerUrlById(sellerId)!;
    expect(s.ai_fallback_count).toBe(0);
    expect(s.failure_kind).toBe('no_price');
    expect(s.consecutive_failures).toBe(2);
    expect(s.last_price).toBeNull();
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM price_history').get() as { n: number }).n).toBe(0);
  });

  it(`goes dormant after ${config.maxConsecutiveFailures} failures, as before`, async () => {
    for (let i = 0; i < config.maxConsecutiveFailures; i++) await checkTrackerUrl(sellerId);
    const s = getTrackerUrlById(sellerId)!;
    expect(s.status).toBe('dormant');
    expect(s.dormant_step).toBe(1);
    expect(s.failure_kind).toBe('no_price');
    expect(vi.mocked(callClaudeJson)).not.toHaveBeenCalled();
  });

  it("a dormant seller's retry stays dormant on a no-price read", async () => {
    for (let i = 0; i < config.maxConsecutiveFailures; i++) await checkTrackerUrl(sellerId);
    updateTrackerUrl(sellerId, { next_retry_at: '2000-01-01 00:00:00' });

    await checkTrackerUrl(sellerId); // the scheduled retry

    const s = getTrackerUrlById(sellerId)!;
    expect(s.status).toBe('dormant');
    expect(s.dormant_step).toBe(2);
    expect(s.failure_kind).toBe('no_price');
    expect(vi.mocked(callClaudeJson)).not.toHaveBeenCalled();
  });
});
