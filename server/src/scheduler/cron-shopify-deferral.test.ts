import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn(),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, getAllTrackers, getTrackerUrlById } from '../db/queries.js';
import { tick, enqueueSellerCheck, _inFlightSellerIds } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { _resetShopifyCacheForTests } from '../scraper/shopify.js';
import {
  _resetShopifyPoolForTests,
  markShopifyHost,
  reportShopify429,
  ShopifyThrottledError,
} from '../scraper/shopify-pool.js';

/**
 * A check held back by the shared Shopify pool's backoff is a deferral, not
 * a failure: the seller says why, but its failure count, status and last
 * check time don't move, so it stays due and is checked once the backoff
 * ends. While the pool backs off, tick() doesn't queue known Shopify stores.
 */

function seed(url: string): { userId: number; sellerId: number } {
  const userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES ('s@example.com', 'h', 'S', 'user', 1)`,
  ).run().lastInsertRowid);
  const tracker = createTracker({ name: 'Log splitter', url, user_id: userId });
  const seller = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number };
  return { userId, sellerId: seller.id };
}

const flush = (): Promise<void> => new Promise(r => setTimeout(r, 0));

describe('scheduler: Shopify pool deferrals', () => {
  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    _resetShopifyPoolForTests();
    _resetShopifyCacheForTests();
    vi.clearAllMocks();
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
    vi.unstubAllEnvs();
  });

  it('a throttled check records the plain message and nothing else', async () => {
    const { userId, sellerId } = seed('https://shop.example/products/acme');
    const before = getTrackerUrlById(sellerId)!;
    vi.mocked(extractPrice).mockRejectedValueOnce(new ShopifyThrottledError(Date.UTC(2026, 0, 2, 15, 42)));

    await enqueueSellerCheck(sellerId);

    const after = getTrackerUrlById(sellerId)!;
    expect(after.last_error).toBe("Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z.");
    expect(after.consecutive_failures).toBe(before.consecutive_failures);
    expect(after.status).toBe(before.status);
    expect(after.failure_kind).toBe(before.failure_kind);
    expect(after.last_checked_at).toBe(before.last_checked_at);
    // Not counted as an errored seller.
    expect(getAllTrackers(userId)[0].errored_seller_count).toBe(0);
  });

  it('a seller that is already failing keeps its real error showing', async () => {
    const { sellerId } = seed('https://shop.example/products/acme');
    getDb().prepare(
      `UPDATE tracker_urls SET last_error = 'HTTP 404 from x', consecutive_failures = 2, status = 'error' WHERE id = ?`,
    ).run(sellerId);
    vi.mocked(extractPrice).mockRejectedValueOnce(new ShopifyThrottledError(Date.now() + 60_000));

    await enqueueSellerCheck(sellerId);

    const after = getTrackerUrlById(sellerId)!;
    expect(after.last_error).toBe('HTTP 404 from x');
    expect(after.consecutive_failures).toBe(2);
    expect(after.status).toBe('error');
  });

  it('a blocked seller keeps its blocked message', async () => {
    const { sellerId } = seed('https://shop.example/products/acme');
    getDb().prepare(
      `UPDATE tracker_urls SET last_error = 'Blocked by the store', consecutive_failures = 0, status = 'blocked' WHERE id = ?`,
    ).run(sellerId);
    vi.mocked(extractPrice).mockRejectedValueOnce(new ShopifyThrottledError(Date.now() + 60_000));

    await enqueueSellerCheck(sellerId, true);

    expect(getTrackerUrlById(sellerId)!.last_error).toBe('Blocked by the store');
  });

  it('a later successful check clears the message', async () => {
    const { sellerId } = seed('https://shop.example/products/acme');
    vi.mocked(extractPrice).mockRejectedValueOnce(new ShopifyThrottledError(Date.now() + 60_000));
    await enqueueSellerCheck(sellerId);
    vi.mocked(extractPrice).mockResolvedValueOnce({
      price: 99, currency: 'USD', strategy: 'shopify-json', finalUrl: 'https://shop.example/products/acme', title: null,
    });
    await enqueueSellerCheck(sellerId, true);
    const after = getTrackerUrlById(sellerId)!;
    expect(after.last_error).toBeNull();
    expect(after.last_price).toBe(99);
  });

  it('tick() holds back known Shopify sellers while the pool backs off, and others still go', async () => {
    const shop = seed('https://shop.example/products/acme');
    const plainTracker = createTracker({ name: 'Other', url: 'https://plain.example/item', user_id: shop.userId });
    const plain = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(plainTracker.id) as { id: number };
    markShopifyHost('shop.example');
    reportShopify429('300');
    const release = holdChecks();

    tick();
    await flush();
    expect(_inFlightSellerIds()).toContain(plain.id);
    expect(_inFlightSellerIds()).not.toContain(shop.sellerId);
    await release();
  });

  it('outside a backoff, tick() queues at most a minute of the pool\'s gap worth of Shopify sellers', async () => {
    const { userId } = seed('https://shop.example/products/p0');
    for (let i = 1; i < 15; i++) {
      createTracker({ name: `Item ${i}`, url: `https://shop.example/products/p${i}`, user_id: userId });
    }
    // Not marked as Shopify: after a restart no host is known, and product
    // URLs still go through the pool (the JSON try), so they're capped too.
    const release = holdChecks();

    tick();
    await flush();
    expect(_inFlightSellerIds()).toHaveLength(12); // 60s / 5s gap

    // Next minute: the 12 are still queued or running, so no room for more.
    tick();
    await flush();
    expect(_inFlightSellerIds()).toHaveLength(12);
    await release();
  });

  describe('a check that was not queued takes up no place at the next tick', () => {
    /** Twelve items at box.example, which is a minute's worth, then one at shop.example. */
    function fullMinute(): { boxed: number[]; next: number } {
      vi.stubEnv('BROWSER_BOX_ENABLED', 'true');
      vi.stubEnv('BROWSER_BOX_TOKEN_SHA256', '0'.repeat(64));
      vi.stubEnv('BROWSER_BOX_HOSTS', 'box.example');
      const { userId } = seed('https://box.example/products/p0');
      getDb().prepare("UPDATE users SET role = 'admin'").run();
      for (let i = 1; i < 12; i++) {
        createTracker({ name: `Item ${i}`, url: `https://box.example/products/p${i}`, user_id: userId });
      }
      createTracker({ name: 'Next', url: 'https://shop.example/products/next', user_id: userId });
      const ids = getDb().prepare('SELECT id FROM tracker_urls ORDER BY id').pluck().all() as number[];
      return { boxed: ids.slice(0, 12), next: ids[12] };
    }

    /** Let the database fail for the statements `which` picks; returns how often it did, and the way back. */
    function failing(which: (sql: string) => boolean): { times: () => number; stop: () => void } {
      const db = getDb();
      const prepare = db.prepare.bind(db);
      let n = 0;
      const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        if (which(sql)) { n++; throw new Error('database is locked'); }
        return prepare(sql);
      }) as never);
      return { times: () => n, stop: () => spy.mockRestore() };
    }
    const routing = (sql: string) => sql.includes('tu.fetch_via, u.role');
    const ofOne = (sql: string) => sql.trimEnd().endsWith('WHERE tu.id = ?');

    it('because queueing it failed', async () => {
      const { next } = fullMinute();
      vi.stubEnv('BROWSER_BOX_HOSTS', ''); // all of them stay with the server
      const db = failing(sql => routing(sql) && ofOne(sql));
      const release = holdChecks();
      tick();
      await flush();
      expect(db.times()).toBe(12);
      expect(_inFlightSellerIds()).toEqual([]);
      db.stop();

      getDb().prepare("UPDATE trackers SET status = 'paused' WHERE name <> 'Next'").run();
      tick();
      await flush();
      expect(_inFlightSellerIds()).toEqual([next]);
      await release();
    });

    it('because it went over to the patient browser just then', async () => {
      const { boxed, next } = fullMinute();
      // The tick's own step that moves them fails, so each goes over when its check is queued.
      const db = failing(sql => routing(sql) && !ofOne(sql));
      const release = holdChecks();
      tick();
      await flush();
      expect(db.times()).toBe(1);
      expect(boxed.map(id => getTrackerUrlById(id)!.fetch_via)).toEqual(boxed.map(() => 'browser_box'));
      expect(_inFlightSellerIds()).toEqual([]);
      db.stop();

      tick();
      await flush();
      expect(_inFlightSellerIds()).toEqual([next]);
      await release();
    });
  });
});

/**
 * Hold every check open (queued or running) until the returned release is
 * called; it ends them as deferrals and waits until none is in flight, so
 * nothing leaks into the next test.
 */
function holdChecks(): () => Promise<void> {
  let reject!: (e: unknown) => void;
  const held = new Promise<never>((_, r) => { reject = r; });
  held.catch(() => {});
  vi.mocked(extractPrice).mockReturnValue(held);
  return async () => {
    reject(new ShopifyThrottledError(Date.now() + 60_000));
    await vi.waitFor(() => expect(_inFlightSellerIds()).toEqual([]));
  };
}
