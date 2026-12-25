import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// A failed scheduled check stores a plain last_error for the failures whose
// raw message is only an HTTP-status echo (blocked / challenge / gone), and
// keeps the raw detail for the rest (timeouts, network, no price).

vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn(),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker } from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { ScrapeError } from '../scraper/retry.js';

const URL = 'https://shop.example/products/widget';

function seedSeller(): number {
  const userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('u@example.com', 'h', 'U', 'user', 1)`,
  ).run().lastInsertRowid);
  const tracker = createTracker({ name: 'Widget', url: URL, threshold_price: 50, user_id: userId });
  return (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number }).id;
}

function sellerRow(id: number) {
  return getDb().prepare('SELECT last_error, failure_kind, status FROM tracker_urls WHERE id = ?').get(id) as {
    last_error: string; failure_kind: string; status: string;
  };
}

describe('cron.ts stored failure message', () => {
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

  it('a plain 403 stores the "store blocks automatic checks" message', async () => {
    const seller = seedSeller();
    vi.mocked(extractPrice).mockRejectedValueOnce(
      new ScrapeError(`HTTP 403 from ${URL}`, false, 403, false, 'blocked'),
    );
    await checkTrackerUrl(seller);
    const row = sellerRow(seller);
    expect(row.failure_kind).toBe('blocked');
    expect(row.last_error).toBe("This store blocks automated requests, so Price Tracker can't read this page.");
  });

  it('a 404 stores the not-found message', async () => {
    const seller = seedSeller();
    vi.mocked(extractPrice).mockRejectedValueOnce(
      new ScrapeError(`HTTP 404 from ${URL}`, false, 404, false, 'listing_gone'),
    );
    await checkTrackerUrl(seller);
    expect(sellerRow(seller).last_error).toMatch(/wasn't found/);
  });

  it('a network error keeps its raw detail', async () => {
    const seller = seedSeller();
    const raw = `Failed to load ${URL}: net::ERR_CONNECTION_RESET`;
    vi.mocked(extractPrice).mockRejectedValueOnce(new ScrapeError(raw, true, undefined, false, 'network'));
    await checkTrackerUrl(seller);
    expect(sellerRow(seller).last_error).toBe(raw);
  });

  it('a page we cannot read fails that check only; the next one is as usual', async () => {
    const seller = seedSeller();
    vi.mocked(extractPrice).mockRejectedValueOnce(new RangeError('made-up'));
    await checkTrackerUrl(seller);
    expect(sellerRow(seller)).toMatchObject({
      failure_kind: 'internal', last_error: 'Something went wrong checking this page. Try again later.',
    });
    vi.mocked(extractPrice).mockResolvedValueOnce({ price: 60, currency: 'USD', strategy: 'json-ld', finalUrl: URL, title: 'Widget' });
    await checkTrackerUrl(seller);
    expect(sellerRow(seller)).toMatchObject({ failure_kind: null, last_error: null });
  });
});
