import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import {
  createSlugForUrl,
  getProductBySlug,
  listAllSlugs,
  createTracker,
  addPriceRecord,
  getDailyMinHistoryForNormalizedUrl,
  getStatsForNormalizedUrl,
} from './queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto, slugRedirectKey } from '../crypto/settings-crypto.js';
import { untitledSlug } from '../lib/public-name.js';

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'A', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

function primarySeller(trackerId: number): { id: number; page_key: string | null } {
  return getDb().prepare(
    'SELECT id, page_key FROM tracker_urls WHERE tracker_id = ? AND position = 0',
  ).get(trackerId) as { id: number; page_key: string | null };
}

function primarySellerId(trackerId: number): number {
  return primarySeller(trackerId).id;
}

/** A price row read on the tracker's primary seller, at a set time. */
function priceAt(trackerId: number, price: number, at: string): void {
  const s = primarySeller(trackerId);
  getDb().prepare(
    `INSERT INTO price_history (tracker_id, tracker_url_id, page_key, price, scraped_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(trackerId, s.id, s.page_key, price, at);
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
});

describe('createSlugForUrl', () => {
  it('inserts a fresh page with a key-only slug and no title', () => {
    const row = createSlugForUrl('amazon.com/dp/B0XYZ');
    expect(row).not.toBeNull();
    expect(row!.normalized_url).toBe('amazon.com/dp/B0XYZ');
    expect(row!.product_title).toBeNull();
    expect(row!.slug).toBe(untitledSlug('amazon.com/dp/B0XYZ'));
  });

  it('skips a slug an old link redirects from, and returns null (not a missing page) when none is free', () => {
    const key = 'shop.example/products/made-up-buoy';
    const addRedirect = getDb().prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 0)');
    addRedirect.run(slugRedirectKey(untitledSlug(key, 0)), 'made-up-elsewhere-aaaaaa');
    expect(createSlugForUrl(key)!.slug).toBe(untitledSlug(key, 4));
    getDb().prepare('DELETE FROM public_product_slugs WHERE normalized_url = ?').run(key);
    for (const extra of [4, 8, 12]) addRedirect.run(slugRedirectKey(untitledSlug(key, extra)), 'made-up-elsewhere-aaaaaa');
    expect(createSlugForUrl(key)).toBeNull();
  });

  it('returns null when normalized_url is empty / null / undefined', () => {
    expect(createSlugForUrl(null)).toBeNull();
    expect(createSlugForUrl(undefined)).toBeNull();
    expect(createSlugForUrl('')).toBeNull();
  });

  it('returns the existing page for a key it already has (INSERT OR IGNORE)', () => {
    const first = createSlugForUrl('amazon.com/dp/B0XYZ');
    const second = createSlugForUrl('amazon.com/dp/B0XYZ');
    expect(second).toEqual(first);
    const n = getDb().prepare('SELECT COUNT(*) AS n FROM public_product_slugs').get() as { n: number };
    expect(n.n).toBe(1);
  });

  it('takes a longer hash when another page already holds the slug', () => {
    getDb().prepare(
      `INSERT INTO public_product_slugs (slug, normalized_url, display_name, created_at) VALUES (?, 'shop.example/other', '', 0)`,
    ).run(untitledSlug('amazon.com/dp/B0XYZ'));
    const row = createSlugForUrl('amazon.com/dp/B0XYZ');
    expect(row!.slug).toBe(untitledSlug('amazon.com/dp/B0XYZ', 4));
  });
});

describe('getProductBySlug', () => {
  it('returns the row by slug', () => {
    const created = createSlugForUrl('amazon.com/dp/B0XYZ');
    const fetched = getProductBySlug(created!.slug);
    // An unbound page shows data for its own stored key.
    // No tracker has this key, so there's no tracker URL to link.
    expect(fetched).toEqual({ ...created, key: 'amazon.com/dp/B0XYZ', tracker_url: null });
  });

  it('returns null for unknown slug', () => {
    expect(getProductBySlug('does-not-exist')).toBeNull();
  });
});

describe('listAllSlugs', () => {
  it('returns titled pages ordered by creation time ascending, and leaves untitled ones out', () => {
    const userId = seedUser('s@x.com');
    const a = createTracker({ name: 'A', url: 'https://example.com/a', user_id: userId });
    const b = createTracker({ name: 'B', url: 'https://example.com/b', user_id: userId });
    createTracker({ name: 'C', url: 'https://example.com/c', user_id: userId });
    getDb().prepare(`UPDATE public_product_slugs SET created_at = 2, product_title = 'Made-up A' WHERE normalized_url = ?`).run(a.normalized_url);
    getDb().prepare(`UPDATE public_product_slugs SET created_at = 1, product_title = 'Made-up B' WHERE normalized_url = ?`).run(b.normalized_url);
    const all = listAllSlugs();
    expect(all.map(r => r.created_at)).toEqual([1, 2]);
    expect(all.every(r => typeof r.slug === 'string')).toBe(true);
  });
});

describe('createTracker auto-creates a public page', () => {
  it('makes a page for a fresh normalized_url, never named or slugged after the tracker', () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({
      name: 'Samsung 990 Pro (for Dad)',
      url: 'https://amazon.com/dp/B0SAMSUNG',
      user_id: userId,
    });
    expect(t.normalized_url).toBe('amazon.com/dp/b0samsung');
    const fetched = getProductBySlug(untitledSlug('amazon.com/dp/b0samsung'));
    expect(fetched).not.toBeNull();
    expect(fetched!.product_title).toBeNull();
    const stored = getDb().prepare('SELECT display_name FROM public_product_slugs').get() as { display_name: string };
    expect(stored.display_name).toBe('');
  });

  it('keeps one page when a second tracker on the same URL is created', () => {
    const userId = seedUser('a@x.com');
    createTracker({ name: 'Original Name', url: 'https://amazon.com/dp/B0X', user_id: userId });
    createTracker({ name: 'Second Name', url: 'https://amazon.com/dp/B0X', user_id: userId });
    const n = getDb().prepare('SELECT COUNT(*) AS n FROM public_product_slugs').get() as { n: number };
    expect(n.n).toBe(1);
  });
});

describe('getDailyMinHistoryForNormalizedUrl', () => {
  it('returns empty array when no history exists', () => {
    const out = getDailyMinHistoryForNormalizedUrl('amazon.com/dp/missing');
    expect(out).toEqual([]);
  });

  it('aggregates daily MIN across multiple trackers + sellers on the same normalized_url', () => {
    const userA = seedUser('a@x.com');
    const userB = seedUser('b@x.com');
    const tA = createTracker({ name: 'A', url: 'https://amazon.com/dp/B0X', user_id: userA });
    const tB = createTracker({ name: 'B', url: 'https://smile.amazon.com/dp/B0X', user_id: userB });
    // Both should share the same normalized_url.
    expect(tA.normalized_url).toBe(tB.normalized_url);

    // Day 1: A=100, B=80 → MIN=80
    priceAt(tA.id, 100, '2026-01-01 10:00:00');
    priceAt(tB.id, 80, '2026-01-01 22:00:00');
    // Day 2: A=70, B=90 → MIN=70
    priceAt(tA.id, 70, '2026-01-02 10:00:00');
    priceAt(tB.id, 90, '2026-01-02 22:00:00');

    const rows = getDailyMinHistoryForNormalizedUrl(tA.normalized_url!);
    expect(rows).toEqual([
      { date: '2026-01-01', price: 80 },
      { date: '2026-01-02', price: 70 },
    ]);
  });

  it('respects startMs filter', () => {
    const userA = seedUser('a@x.com');
    const t = createTracker({ name: 'T', url: 'https://amazon.com/dp/B0F', user_id: userA });
    priceAt(t.id, 50, '2025-12-01 10:00:00');
    priceAt(t.id, 60, '2026-02-01 10:00:00');
    const since = new Date('2026-01-01').getTime();
    const rows = getDailyMinHistoryForNormalizedUrl(t.normalized_url!, since);
    expect(rows).toEqual([{ date: '2026-02-01', price: 60 }]);
  });
});

describe('getStatsForNormalizedUrl', () => {
  it('returns zeroed stats when nothing exists', () => {
    const stats = getStatsForNormalizedUrl('amazon.com/dp/empty');
    expect(stats).toEqual({
      lowest_current_price: null,
      lowest_ever_price: null,
      sample_count: 0,
      first_observed: null,
    });
  });

  it('aggregates lowest current + lowest ever + sample count across trackers', () => {
    const userA = seedUser('a@x.com');
    const userB = seedUser('b@x.com');
    const tA = createTracker({ name: 'A', url: 'https://amazon.com/dp/B0Q', user_id: userA });
    const tB = createTracker({ name: 'B', url: 'https://smile.amazon.com/dp/B0Q', user_id: userB });
    // Set each primary seller's last_price to simulate scrape results.
    getDb().prepare(`UPDATE tracker_urls SET last_price = 250 WHERE id = ?`).run(primarySellerId(tA.id));
    getDb().prepare(`UPDATE tracker_urls SET last_price = 230 WHERE id = ?`).run(primarySellerId(tB.id));
    addPriceRecord(tA.id, 300, 'USD', primarySellerId(tA.id), 'json-ld');
    addPriceRecord(tA.id, 250, 'USD', primarySellerId(tA.id), 'json-ld');
    addPriceRecord(tB.id, 230, 'USD', primarySellerId(tB.id), 'json-ld');

    const stats = getStatsForNormalizedUrl(tA.normalized_url!);
    expect(stats.lowest_current_price).toBe(230);
    expect(stats.lowest_ever_price).toBe(230);
    expect(stats.sample_count).toBe(3);
    expect(stats.first_observed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
