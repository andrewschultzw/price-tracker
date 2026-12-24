import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { currencyFor } from '../lib/currency.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  createTracker, addTrackerUrl, updateTrackerUrl, refreshTrackerAggregates, getTrackerById, getAllTrackers,
  getTrackerStats, getRecentPricesForAllTrackers, getDailyMinHistoryForTracker,
  getRecentSuccessfulPricesForTracker, createPurchase, getSavingsSummary,
  createProject, addProjectTracker, getBasketMembersForProject,
} from './queries.js';

/**
 * A tracker typed with a US link whose second seller is a share link that
 * leads to amazon.de: its euros are never compared with its dollars. Made-up
 * stores, products and users only.
 */
describe("a tracker's minimums stay in its own currency", () => {
  let user: number;
  let trackerId: number;
  let us: number;
  let de: number;

  function reading(sellerId: number, price: number, currency: string, daysAgo: number): void {
    getDb().prepare(
      `INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, scraped_at)
       VALUES (?, ?, ?, ?, 'json-ld', datetime('now', ?))`,
    ).run(trackerId, sellerId, price, currency, `-${daysAgo} days`);
  }

  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    user = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('x@example.test', 'h', 'X', 'user', 1)`,
    ).run().lastInsertRowid);
    trackerId = createTracker({ name: 'Made-up lamp', url: 'https://shop.example/products/lamp', user_id: user }).id;
    us = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(trackerId) as { id: number }).id;
    de = addTrackerUrl(trackerId, 'https://amzn.eu/d/madeup9').id;
    getDb().prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?').run('www.amazon.de/dp/B0MADEUP09', de);
    // Euros are lower in number, dollars higher: a mixed minimum would pick euros.
    reading(us, 60, 'USD', 5);
    reading(de, 30, 'EUR', 4);
    reading(us, 48, 'USD', 3);
    reading(de, 29, 'EUR', 2);
    updateTrackerUrl(us, { last_price: 48 });
    updateTrackerUrl(de, { last_price: 29 });
    refreshTrackerAggregates(trackerId);
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it("the tracker's price and best seller: the lowest in its currency", () => {
    expect(getTrackerById(trackerId)!.last_price).toBe(48);
    expect(getAllTrackers(user)[0].best_seller_url).toBe('https://shop.example/products/lamp');
  });

  it('no seller in its currency has a price: no price, no best seller, and a basket counts it unpriced', () => {
    updateTrackerUrl(us, { last_price: null });
    refreshTrackerAggregates(trackerId);
    expect(getTrackerById(trackerId)!.last_price).toBeNull();
    expect(getAllTrackers(user)[0].best_seller_url).toBeNull();
    const p = createProject({ user_id: user, name: 'Made-up desk', target_total: 100 });
    addProjectTracker({ project_id: p, tracker_id: trackerId, per_item_ceiling: null, position: 0 });
    expect(getBasketMembersForProject(p)[0]).toMatchObject({ last_price: null, currency: 'USD' });
  });

  it('the all-time low, sparklines, daily lows and AI observations count dollars only', () => {
    const stat = getTrackerStats(user)[trackerId];
    expect(stat.min_price).toBe(48);
    expect(stat.sparkline).toEqual([60, 48]);
    expect(getRecentPricesForAllTrackers(user)[trackerId]).toEqual([60, 48]);
    expect(getDailyMinHistoryForTracker(trackerId).map(r => r.price)).toEqual([60, 48]);
    expect(getRecentSuccessfulPricesForTracker(trackerId, 0).map(r => r.price)).toEqual([60, 48]);
  });

  it("a purchase's first price is in its own currency: its seller's, else the tracker's", () => {
    expect(createPurchase(trackerId, { purchase_price: 28, tracker_url_id: de }, { keep_watching: true }).first_price).toBe(30);
    expect(createPurchase(trackerId, { purchase_price: 47 }, { keep_watching: true }).first_price).toBe(60);
  });

  it("basket members carry their tracker's currency; a share link goes by its resolved key", () => {
    const uk = createTracker({ name: 'Made-up kettle', url: 'https://www.amazon.co.uk/dp/B0MADEUP01', user_id: user }).id;
    const share = createTracker({ name: 'Made-up toaster', url: 'https://amzn.eu/d/madeup1', user_id: user }).id;
    getDb().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run('www.amazon.de/dp/B0MADEUP02', share);
    const p = createProject({ user_id: user, name: 'Made-up kitchen', target_total: 100 });
    addProjectTracker({ project_id: p, tracker_id: trackerId, per_item_ceiling: null, position: 0 });
    addProjectTracker({ project_id: p, tracker_id: uk, per_item_ceiling: null, position: 1 });
    addProjectTracker({ project_id: p, tracker_id: share, per_item_ceiling: null, position: 2 });
    expect(getBasketMembersForProject(p).map(m => m.currency)).toEqual(['USD', 'GBP', 'EUR']);
  });

  it('savings: a figure per currency, dollars first; the old fields count dollars only', () => {
    createPurchase(trackerId, { purchase_price: 28, tracker_url_id: de, purchased_at: '2026-02-10T00:00:00Z' }, { keep_watching: true }); // €2
    createPurchase(trackerId, { purchase_price: 50, tracker_url_id: us, purchased_at: '2026-01-05T00:00:00Z' }, { keep_watching: true }); // $10
    createPurchase(trackerId, { purchase_price: 55, quantity: 2, purchased_at: '2026-02-01T00:00:00Z' }, { keep_watching: true }); // $10
    const uk = createTracker({ name: 'Made-up kettle', url: 'https://www.amazon.co.uk/dp/B0MADEUP01', user_id: user }).id;
    getDb().prepare(
      `INSERT INTO price_history (tracker_id, price, currency, source, scraped_at) VALUES (?, 40, 'GBP', 'json-ld', datetime('now', '-9 days'))`,
    ).run(uk);
    createPurchase(uk, { purchase_price: 15, purchased_at: '2026-03-01T00:00:00Z' }, { keep_watching: true }); // £25

    const s = getSavingsSummary();
    expect(s.totals).toEqual([{ currency: 'USD', saved: 20 }, { currency: 'GBP', saved: 25 }, { currency: 'EUR', saved: 2 }]);
    expect(s.total_saved).toBe(20);
    expect(s.monthly).toEqual([{ month: '2026-01', saved: 10 }, { month: '2026-02', saved: 10 }]);
    expect(s.monthly_by_currency).toEqual({
      USD: [{ month: '2026-01', saved: 10 }, { month: '2026-02', saved: 10 }],
      GBP: [{ month: '2026-03', saved: 25 }],
      EUR: [{ month: '2026-02', saved: 2 }],
    });
    expect(s.purchase_count).toBe(4);
    expect(s.since).toBe('2026-01-05T00:00:00Z');
  });
});

/**
 * store_currency() parses a URL in JS: per price row it made the dashboard
 * about 4x slower (getTrackerStats 127 ms to 504 ms on 150k rows, review of
 * #174), and these queries block the server while they run. Each tracker's
 * currency is worked out once, so the calls follow the trackers, never the
 * rows: counted, not timed, so the guard doesn't depend on the machine.
 */
describe('the currency is worked out per tracker, never per price row', () => {
  let user: number;
  let calls: number;
  const ids: number[] = [];

  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    user = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('z@example.test', 'h', 'Z', 'user', 1)`,
    ).run().lastInsertRowid);
    ids.length = 0;
    for (const url of ['https://shop.example/products/a', 'https://www.amazon.co.uk/dp/B0MADEUP06', 'https://www.amazon.de/dp/B0MADEUP07']) {
      ids.push(createTracker({ name: 'Made-up item', url, user_id: user }).id);
    }
    const add = getDb().prepare(
      `INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, scraped_at)
       VALUES (?, (SELECT id FROM tracker_urls WHERE tracker_id = ?), ?, ?, 'json-ld', datetime('now', ?))`,
    );
    getDb().transaction(() => {
      for (let i = 0; i < 2000; i++) {
        ids.forEach((id, k) => add.run(id, id, 10 + (i % 7), ['USD', 'GBP', 'EUR'][k], `-${i} minutes`));
      }
    })();
    // The same function, counted.
    calls = 0;
    getDb().function('store_currency', { deterministic: true }, (key: unknown) => {
      calls++;
      return currencyFor(typeof key === 'string' ? key : null);
    });
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it('the dashboard queries: about one call per tracker for 6,000 rows, with every row still counted', () => {
    const stats = getTrackerStats(user);
    expect(calls).toBeLessThanOrEqual(2 * ids.length);
    expect(ids.map(id => stats[id].min_price)).toEqual([10, 10, 10]);
    expect(ids.map(id => stats[id].sparkline.length)).toEqual([10, 10, 10]);

    calls = 0;
    expect(Object.keys(getRecentPricesForAllTrackers(user))).toHaveLength(3);
    expect(calls).toBeLessThanOrEqual(ids.length);
  });

  it('the one-tracker queries (each scrape, each AI read): no per-row call at all', () => {
    expect(getDailyMinHistoryForTracker(ids[1]).length).toBeGreaterThan(0);
    expect(getRecentSuccessfulPricesForTracker(ids[2], 0)).toHaveLength(2000);
    expect(calls).toBe(0);
  });
});
