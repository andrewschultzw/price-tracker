import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { logger } from '../logger.js';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import {
  addNotification, addPriceRecord, createSlugForUrl, createTracker, getCommunityDealFeed, getOverlapForTracker, listAllSlugs,
  updateTrackerNormalizedUrl, updateTrackerUrl,
} from './queries.js';
import { createAppKey } from '../app-keys/keys.js';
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
  olderBuildRows(seller);
  return { tracker, seller };
}

/** Mark a seller's rows not yet checked by the pass as an older build's: no key_rule (it doesn't write one). */
function olderBuildRows(seller: number): void {
  db().prepare('UPDATE price_history SET key_rule = NULL WHERE tracker_url_id = ? AND key_rule = 2').run(seller);
  db().prepare('UPDATE notifications SET key_rule = NULL WHERE tracker_url_id = ? AND key_rule = 2').run(seller);
}

const keyRules = (seller: number): Array<number | null> =>
  (db().prepare('SELECT key_rule FROM price_history WHERE tracker_url_id = ? ORDER BY id').all(seller) as { key_rule: number | null }[])
    .map(r => r.key_rule);
const alertRules = (seller: number): Array<number | null> =>
  (db().prepare('SELECT key_rule FROM notifications WHERE tracker_url_id = ? ORDER BY id').all(seller) as { key_rule: number | null }[])
    .map(r => r.key_rule);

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
    olderBuildRows(uk.seller);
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
    olderBuildRows(uk.seller);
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

  describe('moves pages as if a private item were not there', () => {
    const seedPrivate = (url: string): Seeded => {
      const owner = user();
      const s = seedLegacy(url, 5, owner);
      const key = createAppKey(owner, 'Helper');
      if (!key.ok) throw new Error('no key');
      db().prepare('UPDATE trackers SET app_key_id = ? WHERE id = ?').run(key.summary.id, s.tracker);
      return s;
    };

    it("a page with no item doesn't follow it to its regional store; its own key moves", () => {
      const own = seedPrivate(UK_URL);
      pagesFor([{ key: US_KEY, tracker: null, title: 'Gadget' }]);
      const before = pages();
      runMigrations();
      expect(trackerKey(own.tracker)).toBe(UK_KEY);
      expect(pages()).toEqual(before);
    });

    it("one on the US store doesn't hold a page back there", () => {
      seedPrivate(US_URL);
      const uk = seedLegacy(UK_URL, 9);
      pagesFor([{ key: US_KEY, tracker: uk.tracker, title: 'Gadget' }]);
      runMigrations();
      expect(pages()).toEqual([expect.objectContaining({ normalized_url: UK_KEY, product_title: 'Gadget', tracker_id: uk.tracker })]);
    });

    it("an older one on the US store doesn't keep an ordinary one there from getting its page", () => {
      seedPrivate(US_URL);
      const uk = seedLegacy(UK_URL, 9);
      const us = seedLegacy(US_URL, 10);
      pagesFor([{ key: US_KEY, tracker: uk.tracker, title: null }]);
      runMigrations();
      expect(pageOn(UK_KEY)!.tracker_id).toBe(uk.tracker);
      expect(pageOn(US_KEY)!.tracker_id).toBe(us.tracker);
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

  describe("this build's own reads (key_rule)", () => {
    /** What cron does on a priced primary read whose page's final URL is `finalUrl` (cron.ts checkTrackerUrl). */
    function scrapeThisBuild(tracker: number, seller: number, finalUrl: string, price: number): void {
      const key = normalizeTrackerUrl(finalUrl)!;
      addPriceRecord(tracker, price, 'USD', seller, 'json-ld', key);
      updateTrackerUrl(seller, { last_price: price, page_key: key, last_source: 'json-ld' });
      if (key !== trackerKey(tracker)) updateTrackerNormalizedUrl(tracker, key);
    }
    /** What the older build does on the same read: the old key rule, and no key_rule. */
    function scrapeOlderBuild(tracker: number, seller: number, finalUrl: string, price: number): void {
      const key = legacyTrackerKey(finalUrl)!;
      db().prepare(`INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, page_key)
        VALUES (?, ?, ?, 'USD', 'json-ld', ?)`).run(tracker, seller, price, key);
      db().prepare(`INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, channel, page_key, source)
        VALUES (?, ?, ?, 100, 'email', ?, 'json-ld')`).run(tracker, seller, price, key);
      db().prepare('UPDATE tracker_urls SET page_key = ?, last_price = ? WHERE id = ?').run(key, price, seller);
      db().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(key, tracker);
    }
    function freshTracker(url: string): Seeded {
      const tracker = createTracker({ name: 'My label', url, user_id: user(), threshold_price: 100 }).id;
      const seller = (db().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker) as { id: number }).id;
      return { tracker, seller };
    }

    const landsOnUs: Array<[string, string, string]> = [
      ['an eBay UK item the store serves on ebay.com', 'https://www.ebay.co.uk/itm/100000000099', 'https://www.ebay.com/itm/100000000099'],
      ['an Amazon UK product that redirects to amazon.com', `https://www.amazon.co.uk/dp/${ASIN}`, US_URL],
      ['a Best Buy Canada product that redirects to bestbuy.com', 'https://www.bestbuy.ca/en-ca/product/made-up/00000099', 'https://www.bestbuy.com/en-ca/product/made-up/00000099'],
    ];

    it.each(landsOnUs)('R1: a read on the US page (%s) is not moved by a later start', (_label, url, final) => {
      runMigrations();
      const s = freshTracker(url);
      scrapeThisBuild(s.tracker, s.seller, final, 20);
      const usKey = normalizeTrackerUrl(final)!;
      // The read's key is the regional URL's old key: the case the pass could mistake for an older build's.
      expect(usKey).toBe(legacyTrackerKey(url));
      const before = snapshot();

      runMigrations();

      expect(priceKeys(s.seller)).toEqual([usKey]);
      expect(sellerKey(s.seller)).toBe(usKey);
      expect(trackerKey(s.tracker)).toBe(usKey);
      expect(keyRules(s.seller)).toEqual([2]);
      expect(snapshot()).toEqual(before);
    });

    it.each(landsOnUs)('R1b: start, read, start, read, start (%s) leaves the tracker on the key its read gave it', (_label, url, final) => {
      runMigrations();
      const s = freshTracker(url);
      const usKey = normalizeTrackerUrl(final)!;
      for (let i = 0; i < 3; i++) {
        scrapeThisBuild(s.tracker, s.seller, final, 20 + i);
        const before = snapshot();
        const warn = vi.spyOn(logger, 'warn');
        runMigrations();
        expect(snapshot(), `start ${i}`).toEqual(before);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
        expect(trackerKey(s.tracker)).toBe(usKey);
        expect(priceKeys(s.seller)).toEqual(Array(i + 1).fill(usKey));
      }
    });

    it("after a rollback, the older build's reads move on redeploy; this build's earlier reads don't", () => {
      runMigrations();
      const ebay = freshTracker('https://www.ebay.co.uk/itm/100000000098');
      const ukKey = 'ebay.co.uk/itm/100000000098';
      const usKey = 'ebay.com/itm/100000000098';
      // This build: one read on the UK page, one that landed on the US page.
      scrapeThisBuild(ebay.tracker, ebay.seller, 'https://www.ebay.co.uk/itm/100000000098', 20);
      scrapeThisBuild(ebay.tracker, ebay.seller, 'https://www.ebay.com/itm/100000000098', 21);
      // Rolled back: the older build reads the UK page and keys it the old way, tracker and seller too.
      scrapeOlderBuild(ebay.tracker, ebay.seller, 'https://www.ebay.co.uk/itm/100000000098', 22);
      expect(priceKeys(ebay.seller)).toEqual([ukKey, usKey, usKey]);
      expect(trackerKey(ebay.tracker)).toBe(usKey);

      runMigrations(); // redeployed

      expect(priceKeys(ebay.seller)).toEqual([ukKey, usKey, ukKey]);
      expect(keyRules(ebay.seller)).toEqual([2, 2, 1]);
      expect(alertKeys(ebay.seller)).toEqual([ukKey]);
      expect(alertRules(ebay.seller)).toEqual([1]);
      expect(sellerKey(ebay.seller)).toBe(ukKey);
      expect(trackerKey(ebay.tracker)).toBe(ukKey);
      expect(pageOn(ukKey)?.tracker_id).toBe(ebay.tracker);

      const before = snapshot();
      const warn = vi.spyOn(logger, 'warn');
      runMigrations();
      expect(snapshot()).toEqual(before);
      expect(warn).not.toHaveBeenCalled();
    });

    it("an older build's row the pass leaves on its key (read on another page) is marked checked and not looked at again", () => {
      runMigrations();
      const uk = freshTracker(UK_URL);
      scrapeThisBuild(uk.tracker, uk.seller, UK_URL, 20);
      // Rolled back: the older build's read landed on another US product's page.
      scrapeOlderBuild(uk.tracker, uk.seller, 'https://www.amazon.com/dp/B0MADEUP66', 21);
      const otherKey = 'amazon.com/dp/b0madeup66';
      expect(keyRules(uk.seller)).toEqual([2, null]);
      const warn = vi.spyOn(logger, 'warn');

      runMigrations(); // redeployed

      expect(priceKeys(uk.seller)).toEqual([UK_KEY, otherKey]);
      expect(keyRules(uk.seller)).toEqual([2, 1]);
      expect(alertKeys(uk.seller)).toEqual([otherKey]);
      expect(alertRules(uk.seller)).toEqual([1]);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ checked: 2, prices: 0, alerts: 0 }), expect.any(String));
      warn.mockClear();
      const before = snapshot();

      runMigrations();

      expect(snapshot()).toEqual(before);
      expect(keyRules(uk.seller)).toEqual([2, 1]);
      expect(alertRules(uk.seller)).toEqual([1]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('reads an unchecked row through the partial index, so a later start reads nothing', () => {
      runMigrations();
      const plan = (sql: string): string =>
        (db().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1) as { detail: string }[]).map(r => r.detail).join(' | ');
      expect(plan('SELECT page_key FROM price_history WHERE tracker_url_id = ? AND key_rule IS NULL AND page_key IS NOT NULL'))
        .toContain('idx_price_history_key_unchecked');
      expect(plan('SELECT page_key FROM notifications WHERE tracker_url_id = ? AND key_rule IS NULL AND page_key IS NOT NULL'))
        .toContain('idx_notifications_key_unchecked');
    });

    it("a row with no key yet (a build before v37) is keyed by the fill, then checked on the next start", () => {
      const uk = seedLegacy(UK_URL, 9);
      db().prepare(`INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source)
        VALUES (?, ?, 8, 'USD', 'json-ld')`).run(uk.tracker, uk.seller);

      runMigrations();

      // The pass moved the seller first, so the fill gives the row the new key.
      expect(priceKeys(uk.seller)).toEqual([UK_KEY, UK_KEY]);
      expect(keyRules(uk.seller)).toEqual([1, null]);
      // This build reads before the next start: the seller is its own now, but the filled row is still unchecked.
      scrapeThisBuild(uk.tracker, uk.seller, UK_URL, 7);
      runMigrations();
      expect(keyRules(uk.seller)).toEqual([1, 1, 2]);
    });

    it("a US seller the pass's URL filter takes (ebay.com) keeps its keys, and its older rows are marked checked", () => {
      const us = seedLegacy('https://www.ebay.com/itm/100000000096', 9);
      expect(keyRules(us.seller)).toEqual([null]);

      runMigrations();

      expect(priceKeys(us.seller)).toEqual(['ebay.com/itm/100000000096']);
      expect(sellerKey(us.seller)).toBe('ebay.com/itm/100000000096');
      expect(keyRules(us.seller)).toEqual([1]);
      expect(alertRules(us.seller)).toEqual([1]);
    });

    it('a seller this build keyed on the US page keeps that key while the pass checks its older rows', () => {
      runMigrations();
      const s = freshTracker('https://www.ebay.co.uk/itm/100000000097');
      const usKey = 'ebay.com/itm/100000000097';
      // A build before v37 left a row with no key; then this build read the item on ebay.com.
      db().prepare(`INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source)
        VALUES (?, ?, 8, 'USD', 'json-ld')`).run(s.tracker, s.seller);
      scrapeThisBuild(s.tracker, s.seller, 'https://www.ebay.com/itm/100000000097', 20);

      runMigrations(); // the fill keys the old row
      runMigrations(); // the pass checks it

      expect(keyRules(s.seller)).toEqual([1, 2]);
      expect(sellerKey(s.seller)).toBe(usKey);
      expect(trackerKey(s.tracker)).toBe(usKey);
    });

    it("this build's writes record their rule; a key copied from the seller is left for the pass", () => {
      const s = freshTracker(UK_URL);
      addPriceRecord(s.tracker, 9, 'USD', s.seller, 'json-ld', UK_KEY);
      addPriceRecord(s.tracker, 8, 'USD', s.seller, 'json-ld');
      addNotification(s.tracker, 9, 100, 'email', s.seller, 'threshold', UK_KEY, 'json-ld');
      addNotification(s.tracker, 8, 100, 'email', s.seller, 'threshold');
      expect(keyRules(s.seller)).toEqual([2, null]);
      expect(alertRules(s.seller)).toEqual([2, null]);
    });
  });
});
