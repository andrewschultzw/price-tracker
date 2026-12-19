import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { logger } from '../logger.js';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import {
  createTracker, addNotification, setSetting, getTrackerById, updateTrackerNormalizedUrl,
  getSlugForTracker, deleteTracker, updateTracker, addTrackerUrl, deleteTrackerUrl, getTrackerUrlsForTracker, addPriceRecord,
} from '../db/queries.js';
import { adoptScrapedTitle } from '../db/tracker-title.js';
import { normalizeTrackerUrl } from '../lib/normalize-url.js';
import publicProductRoutes, { sitemapHandler } from './public-products.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

// Once a public page has a scraped title, it names one product for good. A
// tracker whose primary seller moves to another product (a seller swap, an
// edited link, a store redirect) leaves the titled page on its own key and
// gets a page for the new key, so the old page never shows the other
// product's title, prices or link. Made-up users, stores and products only:
// this repo is public.

const ONE_URL = 'https://store-one.example/products/made-up-widget';
const TWO_URL = 'https://store-two.example/products/made-up-other-thing';
const ONE_TITLE = 'Made-up Widget at Store One';
const TWO_TITLE = 'Made-up Words From Another Site';

function makeApp(): express.Express {
  const app = express();
  app.use('/api/public', publicProductRoutes);
  app.get('/sitemap.xml', sitemapHandler);
  return app;
}

function seedOptedInUser(email: string): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
  setSetting('share_in_deal_feed', 'true', id);
  return id;
}

type PageRow = { slug: string; normalized_url: string; product_title: string | null; tracker_id: number | null };
const pages = (): PageRow[] =>
  getDb().prepare('SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs ORDER BY created_at, slug').all() as PageRow[];
const pageBySlug = (slug: string): PageRow | undefined => pages().find(p => p.slug === slug);
const sitemapSlugs = (xml: string): string[] => [...xml.matchAll(/\/p\/([^<]+)</g)].map(m => m[1]);

/** The scheduler's order for a priced primary-seller scrape: re-key, then title. */
function scrape(trackerId: number, finalKey: string, title: string): void {
  const before = getTrackerById(trackerId)!;
  if (before.normalized_url !== finalKey) updateTrackerNormalizedUrl(trackerId, finalKey);
  adoptScrapedTitle(getTrackerById(trackerId)!, finalKey, title);
}

/** The owner adds a seller on another site and deletes the primary. */
function swapPrimaryTo(trackerId: number, url: string): void {
  addTrackerUrl(trackerId, url);
  const primary = getTrackerUrlsForTracker(trackerId).find(u => u.position === 0)!;
  expect(deleteTrackerUrl(primary.id, trackerId)).toEqual({ deleted: true });
}

/** The tracker's primary seller, which its prices and alerts are read on. */
const primaryId = (trackerId: number): number =>
  getTrackerUrlsForTracker(trackerId).find(u => u.position === 0)!.id;

const ONE_KEY = normalizeTrackerUrl(ONE_URL)!;
const TWO_KEY = normalizeTrackerUrl(TWO_URL)!;

beforeEach(() => {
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

/** A titled page for ONE_URL, owned by a tracker of `userId`. */
function titledPage(userId: number): { trackerId: number; slug: string } {
  const t = createTracker({ name: 'My widget', url: ONE_URL, user_id: userId, threshold_price: 100 });
  expect(getTrackerById(t.id)!.normalized_url).toBe(ONE_KEY);
  scrape(t.id, ONE_KEY, ONE_TITLE);
  return { trackerId: t.id, slug: getSlugForTracker(t.id, ONE_KEY)! };
}

/**
 * The titled page still names product one and shows only product one's
 * data. While a tracker is on its key it links there and stays listed; with
 * none it has no link, prices or sitemap entry, as for a deleted tracker's
 * page; never product two's.
 */
async function expectPageUnchanged(slug: string, trackerStillOnKey: boolean): Promise<void> {
  expect(pageBySlug(slug)).toMatchObject({ normalized_url: ONE_KEY, product_title: ONE_TITLE });
  const app = makeApp();
  const res = await request(app).get(`/api/public/products/${slug}`);
  expect(res.status).toBe(200);
  expect(res.body.display_name).toBe(ONE_TITLE);
  expect(res.body.normalized_url).toBe(ONE_KEY);
  const listed = sitemapSlugs((await request(app).get('/sitemap.xml')).text).includes(slug);
  if (trackerStillOnKey) {
    expect(res.body.product_url).toMatch(/^https:\/\/store-one\.example\//);
    expect(listed).toBe(true);
  } else {
    expect(res.body.product_url).toBeNull();
    expect(res.body.price_history).toEqual([]);
    expect(listed).toBe(false);
  }
}

describe('a titled page stays with its product when its tracker moves to another one', () => {
  it("a primary seller swapped to another site: the page keeps its title and key, never shows the other product, and the tracker gets a new page", async () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);

    swapPrimaryTo(trackerId, TWO_URL);
    // The swap alone already lets go of the page.
    expect(pageBySlug(slug)?.tracker_id).toBeNull();
    scrape(trackerId, TWO_KEY, TWO_TITLE);
    addPriceRecord(trackerId, 42.5, 'USD', primaryId(trackerId), 'json-ld');

    await expectPageUnchanged(slug, false);
    expect(pageBySlug(slug)?.tracker_id).toBeNull();
    const newSlug = getSlugForTracker(trackerId, TWO_KEY)!;
    expect(newSlug).not.toBe(slug);
    expect(pageBySlug(newSlug)).toMatchObject({ normalized_url: TWO_KEY, product_title: TWO_TITLE, tracker_id: trackerId });
    expect((await request(makeApp()).get(`/api/public/products/${newSlug}`)).body.price_history).toHaveLength(1);
  });

  it("the same after the tracker is deleted and another user's tracker takes the page over", async () => {
    const first = seedOptedInUser('pat@example.test');
    const { trackerId: firstTracker, slug } = titledPage(first);
    deleteTracker(firstTracker, first);
    const other = seedOptedInUser('sam@example.test');
    const t = createTracker({ name: 'Widget', url: ONE_URL, user_id: other });
    expect(pageBySlug(slug)?.tracker_id).toBe(t.id);

    swapPrimaryTo(t.id, TWO_URL);
    scrape(t.id, TWO_KEY, TWO_TITLE);
    addPriceRecord(t.id, 42.5, 'USD', primaryId(t.id), 'json-ld');

    await expectPageUnchanged(slug, false);
    expect(pageBySlug(slug)?.tracker_id).toBeNull();
    expect(getSlugForTracker(t.id, TWO_KEY)).not.toBe(slug);
  });

  it('a page left by the swap goes to the oldest other tracker still on its key', async () => {
    const pat = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(pat);
    const sam = seedOptedInUser('sam@example.test');
    const t2 = createTracker({ name: 'Widget', url: ONE_URL, user_id: sam });
    const t3 = createTracker({ name: 'Widget', url: ONE_URL, user_id: sam });

    swapPrimaryTo(trackerId, TWO_URL);

    expect(pageBySlug(slug)?.tracker_id).toBe(t2.id);
    expect(t3.id).toBeGreaterThan(t2.id);
    await expectPageUnchanged(slug, true);
  });

  it("another tracker's scrape of the old product never titles the new page the swap made", () => {
    const pat = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(pat);
    const t2 = createTracker({ name: 'Widget', url: ONE_URL, user_id: seedOptedInUser('sam@example.test') });
    swapPrimaryTo(trackerId, TWO_URL);
    const newSlug = getSlugForTracker(trackerId, TWO_KEY)!;
    expect(pageBySlug(newSlug)).toMatchObject({ normalized_url: TWO_KEY, product_title: null, tracker_id: trackerId });

    // Before the swapped tracker's own next scrape, t2 reads product one.
    scrape(t2.id, ONE_KEY, 'Made-up Widget at Store One (new edition)');

    expect(pageBySlug(newSlug)).toMatchObject({ product_title: null });
    expect(pageBySlug(slug)).toMatchObject({ product_title: 'Made-up Widget at Store One (new edition)' });
  });

  it('a re-key alone (a store redirect to another key) leaves a titled page on its key, and the tracker gets a page for the new key', async () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);
    const MOVED_KEY = 'store-one.example/products/made-up-widget-moved';

    scrape(trackerId, MOVED_KEY, TWO_TITLE);

    await expectPageUnchanged(slug, false);
    const newSlug = getSlugForTracker(trackerId, MOVED_KEY)!;
    expect(pageBySlug(newSlug)).toMatchObject({ normalized_url: MOVED_KEY, product_title: TWO_TITLE, tracker_id: trackerId });
  });

  it("a re-key onto another product's page lets go of the titled page and uses that one; its title isn't touched", async () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);
    const tB = createTracker({ name: 'Other', url: TWO_URL, user_id: userId });
    expect(getTrackerById(tB.id)!.normalized_url).toBe(TWO_KEY);
    scrape(tB.id, TWO_KEY, 'Made-up Other Thing');
    const twoSlug = getSlugForTracker(tB.id, TWO_KEY)!;

    scrape(trackerId, TWO_KEY, 'Made-up Other Thing');

    await expectPageUnchanged(slug, false);
    expect(pageBySlug(slug)?.tracker_id).toBeNull();
    expect(getSlugForTracker(trackerId, TWO_KEY)).toBe(twoSlug);
    expect(pages()).toHaveLength(2);
  });

  it('a re-key away and back again leaves the titled page bound to its tracker', () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);
    const tB = createTracker({ name: 'Other', url: TWO_URL, user_id: userId });
    expect(getTrackerById(tB.id)!.normalized_url).toBe(TWO_KEY);

    updateTrackerNormalizedUrl(trackerId, TWO_KEY); // a transient redirect onto product two
    updateTrackerNormalizedUrl(trackerId, ONE_KEY); // and back

    expect(pageBySlug(slug)).toMatchObject({ normalized_url: ONE_KEY, product_title: ONE_TITLE, tracker_id: trackerId });
    expect(getSlugForTracker(trackerId, ONE_KEY)).toBe(slug);
  });

  it("an edited link (PUT url) lets go of the page too, and makes none for the link; a same-product edit doesn't", () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);

    updateTracker(trackerId, { url: `${ONE_URL}?ref=made-up-share` }, userId);
    expect(pageBySlug(slug)?.tracker_id).toBe(trackerId);

    updateTracker(trackerId, { url: TWO_URL }, userId);
    expect(pageBySlug(slug)?.tracker_id).toBeNull();
    // The edit doesn't change the seller the scheduler scrapes, so a page for
    // the new link would be titled from the old product: none is made.
    expect(pages()).toHaveLength(1);
    adoptScrapedTitle(getTrackerById(trackerId)!, ONE_KEY, ONE_TITLE);
    expect(pages()).toEqual([expect.objectContaining({ slug, normalized_url: ONE_KEY, product_title: ONE_TITLE })]);
  });

  it("another user's edit of the tracker changes nothing", () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);
    const sam = seedOptedInUser('sam@example.test');

    expect(updateTracker(trackerId, { url: TWO_URL }, sam)).toBeUndefined();

    expect(pageBySlug(slug)?.tracker_id).toBe(trackerId);
    expect(pages()).toHaveLength(1);
  });

  it("Deals doesn't list the old page under the new product", async () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);
    swapPrimaryTo(trackerId, TWO_URL);
    scrape(trackerId, TWO_KEY, TWO_TITLE);
    addNotification(trackerId, 80, 100, null, primaryId(trackerId));

    const deals = (await request(makeApp()).get('/api/public/deals')).body.entries as Array<{ slug: string }>;

    expect(deals.map(d => d.slug)).toEqual([getSlugForTracker(trackerId, TWO_KEY)]);
    expect(deals.map(d => d.slug)).not.toContain(slug);
  });
});

describe('a seller delete moves the tracker to the new primary at once', () => {
  it("the tracker's key is the new seller's straight away, so the new page shows only that product", async () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId } = titledPage(userId);
    const stale = getTrackerById(trackerId)!; // as a scrape already running holds it

    swapPrimaryTo(trackerId, TWO_URL);

    expect(getTrackerById(trackerId)!.normalized_url).toBe(TWO_KEY);
    const newSlug = getSlugForTracker(trackerId, TWO_KEY)!;
    const res = await request(makeApp()).get(`/api/public/products/${newSlug}`);
    expect(res.body.normalized_url).toBe(TWO_KEY);
    // A scrape of the deleted seller that was already running lands after
    // the delete: its title goes only to product one's page.
    adoptScrapedTitle(stale, ONE_KEY, 'Made-up Widget at Store One (late read)');
    expect(pageBySlug(newSlug)).toMatchObject({ product_title: null, tracker_id: trackerId });
  });
});

describe('seller delete edge cases', () => {
  it('a page that fails to save never blocks the delete: the seller goes, the old page is let go of, and a warning is logged', () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);
    getDb().exec(`CREATE TRIGGER zz_fail_page BEFORE INSERT ON public_product_slugs
                  BEGIN SELECT RAISE(ABORT, 'made-up failure'); END`);
    const warn = vi.spyOn(logger, 'warn');

    swapPrimaryTo(trackerId, TWO_URL);

    expect(getTrackerUrlsForTracker(trackerId).map(u => u.url)).toEqual([TWO_URL]);
    expect(getTrackerById(trackerId)!.normalized_url).toBe(TWO_KEY);
    expect(pageBySlug(slug)?.tracker_id).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ trackerId }), expect.stringMatching(/public_product_slug/));
    warn.mockRestore();
  });

  it("a tracker with no page of its own gets none from a seller delete (another tracker's page stays put)", () => {
    const userId = seedOptedInUser('pat@example.test');
    const { slug } = titledPage(userId);
    const t2 = createTracker({ name: 'Widget', url: ONE_URL, user_id: userId });

    swapPrimaryTo(t2.id, TWO_URL);

    expect(pages()).toHaveLength(1);
    expect(pageBySlug(slug)?.tracker_id).not.toBe(t2.id);
  });

  it('a new primary whose link has no key still lets go of every page', () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId, slug } = titledPage(userId);
    getDb().prepare(`INSERT INTO tracker_urls (tracker_id, url, position, condition, status) VALUES (?, 'not a link', 1, 'new', 'active')`)
      .run(trackerId);
    const primary = getTrackerUrlsForTracker(trackerId).find(u => u.position === 0)!;

    expect(deleteTrackerUrl(primary.id, trackerId)).toEqual({ deleted: true });

    expect(getTrackerById(trackerId)!.normalized_url).toBeNull();
    expect(pageBySlug(slug)?.tracker_id).toBeNull();
  });

  it("a scrape of a seller deleted meanwhile can't record a price for it (so it never reaches the re-key)", () => {
    const userId = seedOptedInUser('pat@example.test');
    const { trackerId } = titledPage(userId);
    const oldPrimary = getTrackerUrlsForTracker(trackerId).find(u => u.position === 0)!;

    swapPrimaryTo(trackerId, TWO_URL);

    expect(() => addPriceRecord(trackerId, 10, 'USD', oldPrimary.id, 'json-ld')).toThrow(/FOREIGN KEY/);
  });
});

describe("an untitled page whose tracker re-keys onto another product's page", () => {
  it("isn't titled from that product and never lists it twice: the tracker lets go of it and uses that page", async () => {
    const userId = seedOptedInUser('pat@example.test');
    const tB = createTracker({ name: 'Other', url: TWO_URL, user_id: userId });
    scrape(tB.id, TWO_KEY, 'Made-up Other Thing');
    const twoSlug = getSlugForTracker(tB.id, TWO_KEY)!;
    const t = createTracker({ name: 'Widget', url: ONE_URL, user_id: userId });
    const tK = createTracker({ name: 'Widget', url: ONE_URL, user_id: seedOptedInUser('sam@example.test') });
    const oneSlug = getSlugForTracker(t.id, ONE_KEY)!;

    scrape(t.id, TWO_KEY, 'Made-up Other Thing'); // its first scrape redirects to product two

    expect(pageBySlug(oneSlug)).toMatchObject({ normalized_url: ONE_KEY, product_title: null, tracker_id: tK.id });
    expect(getSlugForTracker(t.id, TWO_KEY)).toBe(twoSlug);
    expect(sitemapSlugs((await request(makeApp()).get('/sitemap.xml')).text)).toEqual([twoSlug]);
  });
});

describe('an untitled page still follows its tracker', () => {
  it('a short link page follows its first re-key and then gets its title', () => {
    const userId = seedOptedInUser('pat@example.test');
    const t = createTracker({ name: 'Net', url: 'https://a.co/d/MadeUpNet1', user_id: userId });
    const slug = getSlugForTracker(t.id, getTrackerById(t.id)!.normalized_url)!;

    scrape(t.id, 'amazon.com/dp/b0madeup01', 'Made-up Landing Net');

    expect(pages()).toEqual([expect.objectContaining({
      normalized_url: 'amazon.com/dp/b0madeup01', product_title: 'Made-up Landing Net', tracker_id: t.id,
    })]);
    expect(pages()[0].slug).not.toBe(slug); // renamed to its title slug
  });

  it('a swap before the first title gives the tracker a fresh page for the new seller; the old one is left untitled', () => {
    const userId = seedOptedInUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: ONE_URL, user_id: userId });
    const oldSlug = getSlugForTracker(t.id, ONE_KEY)!;

    swapPrimaryTo(t.id, TWO_URL);
    scrape(t.id, TWO_KEY, TWO_TITLE);

    expect(pageBySlug(oldSlug)).toMatchObject({ normalized_url: ONE_KEY, product_title: null, tracker_id: null });
    expect(pageBySlug(getSlugForTracker(t.id, TWO_KEY)!)).toMatchObject({ normalized_url: TWO_KEY, product_title: TWO_TITLE, tracker_id: t.id });
  });
});
