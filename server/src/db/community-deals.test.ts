import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import {
  createTracker,
  setSetting,
  addNotification as addNotificationRow,
  getCommunityDealFeed,
} from './queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** The tracker's primary seller: the scheduler records each alert from a seller, on its page. */
function primarySeller(trackerId: number): { id: number; page_key: string | null } {
  return getDb().prepare('SELECT id, page_key FROM tracker_urls WHERE tracker_id = ? AND position = 0')
    .get(trackerId) as { id: number; page_key: string | null };
}

/** An alert as the scheduler writes it: from the primary seller, on that seller's page. */
function addNotification(trackerId: number, price: number, threshold: number, channel: string | null = null, _seller: null = null, type = 'threshold') {
  return addNotificationRow(trackerId, price, threshold, channel, primarySeller(trackerId).id, type);
}

/** Raw insert with a chosen sent_at, from the primary seller on its page. */
function insertNotification(trackerId: number, price: number, threshold: number, sentAtSql: string): void {
  const s = primarySeller(trackerId);
  getDb().prepare(`
    INSERT INTO notifications (tracker_id, tracker_url_id, page_key, price, threshold_price, sent_at)
    VALUES (?, ?, ?, ?, ?, ${sentAtSql})
  `).run(trackerId, s.id, s.page_key, price, threshold);
}

/**
 * Insert a user and (optionally) opt them into the deal feed.
 * Returns the new user id.
 */
function seedUser(email: string, optIn: boolean): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'A', 'user', 1)`,
  ).run(email).lastInsertRowid);
  if (optIn) {
    setSetting('share_in_deal_feed', 'true', id);
  }
  return id;
}

/**
 * Create a tracker and let createTracker make the public page for its
 * normalized URL — same path used by the production tracker-creation flow —
 * then give the page `productTitle` as if a scrape had read it from the store
 * (the only name the feed shows). The tracker gets a different, private
 * name so a test would see it leak. Returns the tracker.
 */
function seedTrackerWithSlug(userId: number, url: string, productTitle: string) {
  const t = createTracker({ name: `${productTitle} (my own label)`, url, user_id: userId });
  getDb().prepare('UPDATE public_product_slugs SET product_title = ? WHERE normalized_url = ?')
    .run(productTitle, t.normalized_url);
  return t;
}

/**
 * Insert a notification with a custom sent_at (so we can construct
 * recency edge cases). Uses raw SQL because addNotification()'s default
 * sent_at is `now`.
 */
function seedNotification(
  trackerId: number,
  price: number,
  threshold: number,
  sentAt: string,
): void {
  const s = primarySeller(trackerId);
  getDb().prepare(`
    INSERT INTO notifications (tracker_id, tracker_url_id, page_key, price, threshold_price, sent_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(trackerId, s.id, s.page_key, price, threshold, sentAt);
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
});

describe('getCommunityDealFeed', () => {
  it('returns [] when no users are opted in', () => {
    const u = seedUser('a@x.com', false);
    const t = seedTrackerWithSlug(u, 'https://amazon.com/dp/B0OPT0', 'Widget');
    addNotification(t.id, 50, 100);
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it('returns one entry when an opted-in user has a recent threshold-beating notification', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://amazon.com/dp/B0OPT1', 'Sample Product');
    addNotification(t.id, 80, 100);
    const feed = getCommunityDealFeed();
    expect(feed).toHaveLength(1);
    expect(feed[0].display_name).toBe('Sample Product');
    expect(feed[0].current_price).toBe(80);
    expect(feed[0].threshold_price).toBe(100);
    expect(feed[0].drop_pct).toBeCloseTo(0.2, 5);
    expect(feed[0].normalized_url).toBe('amazon.com/dp/b0opt1');
    // Just-now notification rounds to 0 hours ago.
    expect(feed[0].hours_ago).toBeGreaterThanOrEqual(0);
    expect(feed[0].hours_ago).toBeLessThan(2);
    expect(typeof feed[0].slug).toBe('string');
    expect(feed[0].slug.length).toBeGreaterThan(0);
    // The scraped title, never the user's own tracker name.
    expect(JSON.stringify(feed)).not.toContain('my own label');
  });

  it('leaves out a product whose page has no scraped title yet', () => {
    const u = seedUser('a@x.com', true);
    const t = createTracker({ name: 'Amazon Product B0EXAMPLE1', url: 'https://amazon.com/dp/B0EXAMPLE1', user_id: u });
    addNotification(t.id, 80, 100);
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it('excludes notifications belonging to opted-out users', () => {
    const a = seedUser('a@x.com', true);
    const b = seedUser('b@x.com', false);
    const tA = seedTrackerWithSlug(a, 'https://amazon.com/dp/B0AAA', 'Product A');
    const tB = seedTrackerWithSlug(b, 'https://amazon.com/dp/B0BBB', 'Product B');
    addNotification(tA.id, 70, 100);
    addNotification(tB.id, 60, 100);
    const feed = getCommunityDealFeed();
    expect(feed).toHaveLength(1);
    expect(feed[0].display_name).toBe('Product A');
  });

  it('excludes notifications older than 7 days', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://amazon.com/dp/B0OLD', 'Old Deal');
    seedNotification(t.id, 50, 100, '2024-01-01 12:00:00');
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it('excludes notifications for trackers without a normalized_url', () => {
    const u = seedUser('a@x.com', true);
    // A non-URL "tracker name" produces normalized_url = null in createTracker.
    const t = seedTrackerWithSlug(u, 'not-a-url', 'Orphan');
    expect(t.normalized_url).toBeNull();
    addNotification(t.id, 10, 50);
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it('excludes products without a public_product_slug entry', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://amazon.com/dp/B0SLUG', 'Slugless');
    // Drop the auto-created slug — simulates an orphan tracker that bypassed
    // createSlugForUrl (legacy data).
    getDb().prepare(`DELETE FROM public_product_slugs WHERE normalized_url = ?`).run(t.normalized_url);
    addNotification(t.id, 50, 100);
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it('sorts by drop_pct descending — biggest deal first', () => {
    const u = seedUser('a@x.com', true);
    const tSmall = seedTrackerWithSlug(u, 'https://amazon.com/dp/B0SMALL', 'Small Drop');
    const tBig = seedTrackerWithSlug(u, 'https://amazon.com/dp/B0BIG', 'Big Drop');
    addNotification(tSmall.id, 90, 100); // 10% drop
    addNotification(tBig.id, 70, 100);   // 30% drop
    const feed = getCommunityDealFeed();
    expect(feed.map(e => e.display_name)).toEqual(['Big Drop', 'Small Drop']);
  });

  it('collapses duplicate-product notifications to the most recent one', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://amazon.com/dp/B0DUP', 'Dup Product');
    // Older notification: 12 hours ago. Newer: now.
    insertNotification(t.id, 80, 100, "datetime('now', '-12 hours')");
    addNotification(t.id, 80, 100); // most recent (sent_at defaults to now)

    const feed = getCommunityDealFeed();
    expect(feed).toHaveLength(1);
    // hours_ago should reflect the most-recent notification (≈ 0), not the
    // 12-hour-old one.
    expect(feed[0].hours_ago).toBeLessThan(2);
  });

  it('a restock at or below the target is a deal', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-net', 'Made-up Net');
    addNotification(t.id, 70, 100, null, null, 'back_in_stock');
    const feed = getCommunityDealFeed();
    expect(feed).toHaveLength(1);
    expect(feed[0].drop_pct).toBeCloseTo(0.3);
  });

  it('a restock or record-low alert above the target is not a deal', () => {
    const u = seedUser('a@x.com', true);
    const restock = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-rod', 'Made-up Rod');
    const low = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-reel', 'Made-up Reel');
    // Both alerts fire above the tracker's $100 target and store it.
    addNotification(restock.id, 131, 100, null, null, 'back_in_stock');
    addNotification(low.id, 120, 100, null, null, 'low_30d');
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it("a newer non-threshold alert doesn't hide the tracker's last real deal", () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-lure', 'Made-up Lure');
    addNotification(t.id, 80, 100); // the deal: 20% below
    addNotification(t.id, 131, 100, null, null, 'back_in_stock'); // later, above the target
    const feed = getCommunityDealFeed();
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ current_price: 80, threshold_price: 100 });
    expect(feed[0].drop_pct).toBeCloseTo(0.2);
  });

  it('a price exactly at the target is a deal, at 0% below', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-hook', 'Made-up Hook');
    addNotification(t.id, 100, 100);
    const feed = getCommunityDealFeed();
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ current_price: 100, threshold_price: 100, drop_pct: 0 });
  });

  it("a deal older than a week isn't listed, and a newer one in the week is", () => {
    const u = seedUser('a@x.com', true);
    const stale = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-bait', 'Made-up Bait');
    const fresh = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-sinker', 'Made-up Sinker');
    // The stale tracker's only deal is 8 days old; this week's alert is above the target.
    insertNotification(stale.id, 60, 100, "datetime('now', '-8 days')");
    addNotification(stale.id, 131, 100, null, null, 'back_in_stock');
    // The fresh tracker had an old deal and a new one; the new one is listed.
    seedNotification(fresh.id, 50, 100, '2024-01-01 12:00:00');
    addNotification(fresh.id, 90, 100);
    const feed = getCommunityDealFeed();
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ display_name: 'Made-up Sinker', current_price: 90 });
  });

  it('never lists a price of 0 as a deal', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-float', 'Made-up Float');
    addNotification(t.id, 0, 100);
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it('never lists a price above its threshold, whatever the alert says', () => {
    const u = seedUser('a@x.com', true);
    const t = seedTrackerWithSlug(u, 'https://shop.example/products/made-up-line', 'Made-up Line');
    seedNotification(t.id, 131, 100, new Date().toISOString().replace('T', ' ').slice(0, 19));
    expect(getCommunityDealFeed()).toEqual([]);
  });

  it('honors the limit parameter', () => {
    const u = seedUser('a@x.com', true);
    for (let i = 0; i < 5; i++) {
      const t = seedTrackerWithSlug(u, `https://amazon.com/dp/B0LIM${i}`, `Product ${i}`);
      // Vary the price so drop_pct differs and the sort order is well-defined.
      addNotification(t.id, 100 - i * 5, 100);
    }
    expect(getCommunityDealFeed(2)).toHaveLength(2);
    expect(getCommunityDealFeed(5)).toHaveLength(5);
  });
});
