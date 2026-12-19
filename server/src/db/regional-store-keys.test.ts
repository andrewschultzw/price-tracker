import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { logger } from '../logger.js';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { addNotification, addPriceRecord, createSlugForUrl, createTracker, getCommunityDealFeed, getOverlapForTracker, listAllSlugs } from './queries.js';
import { legacyTrackerKey, normalizeTrackerUrl } from '../lib/normalize-url.js';
import publicProductRoutes from '../routes/public-products.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/**
 * Regional stores keyed apart: the every-start pass (rekeyRegionalStores)
 * moves what a build before the split keyed under the US store. Each test
 * seeds a database as that build left it, then starts. Made-up users,
 * products and ASINs only.
 */

const ASIN = 'B0MADEUP77';
const US_URL = `https://www.amazon.com/dp/${ASIN}`;
const UK_URL = `https://www.amazon.co.uk/dp/${ASIN}`;
const DE_URL = `https://www.amazon.de/dp/${ASIN}`;
const US_KEY = `amazon.com/dp/${ASIN.toLowerCase()}`;
const UK_KEY = `amazon.co.uk/dp/${ASIN.toLowerCase()}`;
const DE_KEY = `amazon.de/dp/${ASIN.toLowerCase()}`;

type Seeded = { tracker: number; seller: number };
type PageRow = { slug: string; normalized_url: string; product_title: string | null; tracker_id: number | null };

const db = () => getDb();
const pages = (): PageRow[] =>
  db().prepare('SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs ORDER BY created_at, slug').all() as PageRow[];
const pageOn = (key: string): PageRow | undefined =>
  db().prepare('SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs WHERE normalized_url = ?').get(key) as PageRow | undefined;
const trackerKey = (id: number): string =>
  (db().prepare('SELECT normalized_url FROM trackers WHERE id = ?').get(id) as { normalized_url: string }).normalized_url;
const sellerKey = (id: number): string =>
  (db().prepare('SELECT page_key FROM tracker_urls WHERE id = ?').get(id) as { page_key: string }).page_key;
const priceKeys = (seller: number): string[] =>
  (db().prepare('SELECT page_key FROM price_history WHERE tracker_url_id = ? ORDER BY id').all(seller) as { page_key: string }[]).map(r => r.page_key);
const alertKeys = (seller: number): string[] =>
  (db().prepare('SELECT page_key FROM notifications WHERE tracker_url_id = ? ORDER BY id').all(seller) as { page_key: string }[]).map(r => r.page_key);
const snapshot = () => ({
  pages: pages(),
  trackers: db().prepare('SELECT id, normalized_url FROM trackers ORDER BY id').all(),
  sellers: db().prepare('SELECT id, page_key FROM tracker_urls ORDER BY id').all(),
  prices: db().prepare('SELECT id, page_key FROM price_history ORDER BY id').all(),
  alerts: db().prepare('SELECT id, page_key FROM notifications ORDER BY id').all(),
});

let userN = 0;
function user(): number {
  userN++;
  const id = Number(db().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', ?, 'user', 1)`,
  ).run(`user${userN}@example.test`, `User ${userN}`).lastInsertRowid);
  db().prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'share_in_deal_feed', 'true')").run(id);
  return id;
}

/**
 * A tracker as a build before the split left it: its key, its seller's key
 * and its price row and alert all under the URL's old key, its seller's
 * current price set. Pages are made by the test (pagesFor), not here.
 */
function seedLegacy(url: string, price: number, owner = user()): Seeded {
  const tracker = createTracker({ name: 'My label', url, user_id: owner, threshold_price: 100 }).id;
  const seller = (db().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker) as { id: number }).id;
  const old = legacyTrackerKey(url)!;
  db().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(old, tracker);
  db().prepare("UPDATE tracker_urls SET page_key = ?, last_price = ?, last_source = 'json-ld' WHERE id = ?").run(old, price, seller);
  addPriceRecord(tracker, price, 'USD', seller, 'json-ld', old);
  addNotification(tracker, price, 100, 'email', seller, 'threshold', old, 'json-ld');
  return { tracker, seller };
}

/** Replace the pages createTracker made with one page per given old key, bound and titled as given. */
function pagesFor(specs: Array<{ key: string; tracker: number | null; title: string | null }>): void {
  db().prepare('DELETE FROM public_product_slugs').run();
  for (const s of specs) {
    createSlugForUrl(s.key, s.tracker);
    db().prepare('UPDATE public_product_slugs SET product_title = ?, tracker_id = ? WHERE normalized_url = ?').run(s.title, s.tracker, s.key);
  }
}

function app(): express.Express {
  const a = express();
  a.use('/api/public', publicProductRoutes);
  return a;
}

describe('regional stores keyed apart (every-start pass)', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const d = new Database(':memory:');
    d.pragma('foreign_keys = ON');
    _setDbForTesting(d);
    initializeSchema();
  });
  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
    vi.restoreAllMocks();
  });

  it("moves a UK seller's key, rows and tracker; a US tracker on the same ASIN stays", () => {
    const uk = seedLegacy(UK_URL, 9);
    const us = seedLegacy(US_URL, 20);
    pagesFor([{ key: US_KEY, tracker: us.tracker, title: 'Made-up Widget' }]);

    runMigrations();

    expect(trackerKey(uk.tracker)).toBe(UK_KEY);
    expect(sellerKey(uk.seller)).toBe(UK_KEY);
    expect(priceKeys(uk.seller)).toEqual([UK_KEY]);
    expect(alertKeys(uk.seller)).toEqual([UK_KEY]);
    expect(trackerKey(us.tracker)).toBe(US_KEY);
    expect(sellerKey(us.seller)).toBe(US_KEY);
    expect(priceKeys(us.seller)).toEqual([US_KEY]);
  });

  it('a second start changes nothing and logs nothing', () => {
    seedLegacy(UK_URL, 9);
    const us = seedLegacy(US_URL, 20);
    pagesFor([{ key: US_KEY, tracker: us.tracker, title: 'Made-up Widget' }]);
    runMigrations();
    const before = snapshot();
    const warn = vi.spyOn(logger, 'warn');

    runMigrations();

    expect(snapshot()).toEqual(before);
    expect(warn).not.toHaveBeenCalled();
  });

  it('moves rows an older build keys the old way after a rollback, on the next start', () => {
    const uk = seedLegacy(UK_URL, 9);
    runMigrations();
    // The older build, while it runs: its read keys the old way again.
    addPriceRecord(uk.tracker, 8, 'USD', uk.seller, 'json-ld', US_KEY);
    db().prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?').run(US_KEY, uk.seller);
    db().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(US_KEY, uk.tracker);

    runMigrations();

    expect(priceKeys(uk.seller)).toEqual([UK_KEY, UK_KEY]);
    expect(sellerKey(uk.seller)).toBe(UK_KEY);
    expect(trackerKey(uk.tracker)).toBe(UK_KEY);
  });

  it("leaves what it can't show: a row read on another page, a seller with no key, a short-link tracker", () => {
    const uk = seedLegacy(UK_URL, 9);
    addPriceRecord(uk.tracker, 7, 'USD', uk.seller, 'json-ld', 'shop.example/made-up');
    addPriceRecord(uk.tracker, 6, 'USD', uk.seller, 'json-ld', '');
    const short = seedLegacy('https://a.co/d/MadeUpUk77', 9);
    // Its first read resolved to the UK store; the build before the split keyed it as US.
    db().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(US_KEY, short.tracker);
    db().prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?').run(US_KEY, short.seller);

    runMigrations();

    expect(priceKeys(uk.seller)).toEqual([UK_KEY, 'shop.example/made-up', '']);
    expect(trackerKey(short.tracker)).toBe(US_KEY);
    expect(sellerKey(short.seller)).toBe(US_KEY);
  });

  it.each([
    ['an eBay regional store', 'https://www.ebay.de/itm/100000000077', 'ebay.de/itm/100000000077'],
    ['a Canadian store', 'https://www.bestbuy.ca/en-ca/product/made-up/00000077', 'bestbuy.ca/en-ca/product/made-up/00000077'],
    ['an Amazon store outside the alias table (to the ASIN key)', `https://www.amazon.in/Made-Up-Widget/dp/${ASIN}`, `amazon.in/dp/${ASIN.toLowerCase()}`],
  ])('moves %s', (_label, url, key) => {
    const s = seedLegacy(url, 9);
    expect(legacyTrackerKey(url)).not.toBe(key);
    expect(normalizeTrackerUrl(url)).toBe(key);

    runMigrations();

    expect(trackerKey(s.tracker)).toBe(key);
    expect(sellerKey(s.seller)).toBe(key);
    expect(priceKeys(s.seller)).toEqual([key]);
    expect(pageOn(key)?.tracker_id).toBe(s.tracker);
  });

  it("a tracker moves by its primary seller's URL (what it's re-keyed from), not an edited tracker URL", () => {
    // trackers.url edited to the UK store alone (PUT /api/trackers/:id): the seller still reads the US page.
    const edited = seedLegacy(US_URL, 20);
    db().prepare('UPDATE trackers SET url = ? WHERE id = ?').run(UK_URL, edited.tracker);
    // And the reverse: a UK seller under a tracker URL edited to the US store.
    const reverse = seedLegacy(UK_URL, 9);
    db().prepare('UPDATE trackers SET url = ? WHERE id = ?').run(US_URL, reverse.tracker);
    pagesFor([{ key: US_KEY, tracker: edited.tracker, title: 'Made-up Widget' }]);
    const slug = pageOn(US_KEY)!.slug;

    runMigrations();
    runMigrations();

    expect(trackerKey(edited.tracker)).toBe(US_KEY);
    expect(pageOn(US_KEY)).toMatchObject({ slug, tracker_id: edited.tracker, product_title: 'Made-up Widget' });
    expect(trackerKey(reverse.tracker)).toBe(UK_KEY);
  });

  it.each([
    ['a port', 'https://www.bestbuy.ca:443/en-ca/product/made-up/00000078', 'bestbuy.ca/en-ca/product/made-up/00000078'],
    ['no path', 'https://www.bestbuy.ca?sku=00000079', 'bestbuy.ca/?sku=00000079'],
    ['a trailing dot', 'https://www.ebay.co.uk./itm/100000000078', 'ebay.co.uk/itm/100000000078'],
    ['amazon.com in its query', 'https://www.amazon.co.uk/s?k=made-up&from=www.amazon.com/', 'amazon.co.uk/s?from=www.amazon.com/&k=made-up'],
  ])("moves a seller whose URL has %s (the pass's URL filter takes it)", (_label, url, key) => {
    expect(normalizeTrackerUrl(url)).toBe(key);
    const s = seedLegacy(url, 9);

    runMigrations();

    expect(sellerKey(s.seller)).toBe(key);
    expect(priceKeys(s.seller)).toEqual([key]);
  });

  describe('pages', () => {
    it("doesn't move a page with its regional trackers when it's bound to a tracker outside them", () => {
      const uk = seedLegacy(UK_URL, 9);
      const other = seedLegacy('https://shop.example/made-up-other', 30);
      // Left bound to a tracker that has since moved to another product.
      pagesFor([{ key: US_KEY, tracker: other.tracker, title: 'Made-up Widget' }]);
      const slug = pageOn(US_KEY)!.slug;

      runMigrations();

      expect(pageOn(US_KEY)).toMatchObject({ slug, product_title: 'Made-up Widget' });
      expect(pageOn(UK_KEY)).toMatchObject({ tracker_id: uk.tracker });
    });

    it('a titled page whose only trackers are on one regional store moves with them: slug, title and its history', async () => {
      const a = seedLegacy(UK_URL, 9);
      const b = seedLegacy(UK_URL, 11);
      pagesFor([{ key: US_KEY, tracker: a.tracker, title: 'Made-up Widget' }]);
      const slug = pageOn(US_KEY)!.slug;

      runMigrations();

      expect(pages()).toEqual([{ slug, normalized_url: UK_KEY, product_title: 'Made-up Widget', tracker_id: a.tracker }]);
      expect(listAllSlugs().map(p => p.slug)).toEqual([slug]);
      const res = await request(app()).get(`/api/public/products/${slug}`);
      expect(res.status).toBe(200);
      expect(res.body.normalized_url).toBe(UK_KEY);
      expect(res.body.product_url).toBe(`https://www.amazon.co.uk/dp/${ASIN}`);
      expect(res.body.sample_count).toBe(2);
      expect(res.body.lowest_current_price).toBe(9);
      expect(trackerKey(b.tracker)).toBe(UK_KEY);
    });

    it("a page shared with a US tracker follows #146: it stays on the US key with the US tracker; the UK tracker gets its own", async () => {
      const uk = seedLegacy(UK_URL, 9);
      const us = seedLegacy(US_URL, 20);
      pagesFor([{ key: US_KEY, tracker: uk.tracker, title: 'Made-up Widget' }]);
      const slug = pageOn(US_KEY)!.slug;

      runMigrations();

      expect(pageOn(US_KEY)).toMatchObject({ slug, product_title: 'Made-up Widget', tracker_id: us.tracker });
      expect(pageOn(UK_KEY)).toMatchObject({ product_title: null, tracker_id: uk.tracker });
      // Each page counts only its own store's prices now.
      const usPage = await request(app()).get(`/api/public/products/${slug}`);
      expect(usPage.body.sample_count).toBe(1);
      expect(usPage.body.lowest_current_price).toBe(20);
      const ukPage = await request(app()).get(`/api/public/products/${pageOn(UK_KEY)!.slug}`);
      expect(ukPage.body.sample_count).toBe(1);
      expect(ukPage.body.lowest_current_price).toBe(9);
    });

    it('an untitled page shared with a US tracker moves with the UK tracker (#146), and the US tracker gets a page again', () => {
      const uk = seedLegacy(UK_URL, 9);
      const us = seedLegacy(US_URL, 20);
      pagesFor([{ key: US_KEY, tracker: uk.tracker, title: null }]);
      const slug = pageOn(US_KEY)!.slug;

      runMigrations();

      expect(pageOn(UK_KEY)).toMatchObject({ slug, tracker_id: uk.tracker });
      expect(pageOn(US_KEY)).toMatchObject({ product_title: null, tracker_id: us.tracker });
    });

    it('trackers splitting to two regional stores follow #146: the titled page is let go of, each store gets its own page', () => {
      const uk = seedLegacy(UK_URL, 9);
      const de = seedLegacy(DE_URL, 10);
      pagesFor([{ key: US_KEY, tracker: uk.tracker, title: 'Made-up Widget' }]);
      const slug = pageOn(US_KEY)!.slug;

      runMigrations();

      expect(pageOn(US_KEY)).toMatchObject({ slug, product_title: 'Made-up Widget', tracker_id: null });
      expect(pageOn(UK_KEY)).toMatchObject({ product_title: null, tracker_id: uk.tracker });
      expect(pageOn(DE_KEY)).toMatchObject({ product_title: null, tracker_id: de.tracker });
      expect(listAllSlugs()).toEqual([]);
    });

    it("doesn't move a page onto a key another page already owns", () => {
      const uk = seedLegacy(UK_URL, 9);
      pagesFor([
        { key: US_KEY, tracker: uk.tracker, title: 'Made-up Widget' },
        { key: UK_KEY, tracker: null, title: 'Made-up Widget (UK)' },
      ]);
      const ukSlug = pageOn(UK_KEY)!.slug;

      runMigrations();

      // #146: the titled page is let go of; the UK tracker adopts the UK page.
      expect(pageOn(US_KEY)).toMatchObject({ tracker_id: null, product_title: 'Made-up Widget' });
      expect(pageOn(UK_KEY)).toMatchObject({ slug: ukSlug, tracker_id: uk.tracker });
    });
  });

  it("a UK tracker is no longer a US tracker's peer, and the community low and Deals split", () => {
    const uk = seedLegacy(UK_URL, 9);
    const usOwner = user();
    const us = seedLegacy(US_URL, 20, usOwner);
    pagesFor([{ key: US_KEY, tracker: us.tracker, title: 'Made-up Widget' }]);
    expect(getOverlapForTracker(us.tracker, usOwner)).toMatchObject({ count: 1, communityLow: 9 });

    runMigrations();
    db().prepare("UPDATE public_product_slugs SET product_title = 'Made-up Widget (UK)' WHERE normalized_url = ?").run(UK_KEY);

    expect(getOverlapForTracker(us.tracker, usOwner)).toMatchObject({ count: 0, communityLow: 20 });
    const deals = getCommunityDealFeed().map(d => [d.normalized_url, d.current_price]);
    expect(deals).toEqual(expect.arrayContaining([[US_KEY, 20], [UK_KEY, 9]]));
    expect(deals).toHaveLength(2);
    expect(uk.tracker).toBeGreaterThan(0);
  });
});
