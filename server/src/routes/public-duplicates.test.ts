import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import {
  createTracker, addNotification, setSetting, getTrackerById, updateTrackerNormalizedUrl,
  getSlugForTracker, deleteTracker,
} from '../db/queries.js';
import { adoptScrapedTitle } from '../db/tracker-title.js';
import publicProductRoutes, { publicPageRedirect, sitemapHandler } from './public-products.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

// A short link and the full URL it resolves to are one product. Each
// tracker gets a page for its own key when it is added; once the short
// link's tracker resolves to the full URL, its page folds into the page that
// owns that key, and the short page's slug redirects there.
// Made-up users, stores and products only: this repo is public.

// A store short link (made-up code) and the made-up product page it resolves to.
const SHORT_URL = 'https://a.co/d/MadeUpNet1';
const SHORT_KEY = 'amazon.com/d/madeupnet1';
const LONG_URL = 'https://www.amazon.com/dp/B0MADEUP01';
const LONG_KEY = 'amazon.com/dp/b0madeup01';

function makeApp(): express.Express {
  const app = express();
  app.use('/api/public', publicProductRoutes);
  app.get('/sitemap.xml', sitemapHandler);
  app.get('/p/:slug', publicPageRedirect);
  app.get('*', (_req, res) => { res.send('the client app'); });
  return app;
}

function seedOptedInUser(email = 'pat@example.test'): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
  setSetting('share_in_deal_feed', 'true', id);
  return id;
}

type PageRow = { slug: string; normalized_url: string; product_title: string | null; tracker_id: number | null };
const pages = (): PageRow[] =>
  getDb().prepare('SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs ORDER BY created_at, slug').all() as PageRow[];
const slugFor = (key: string): string =>
  (getDb().prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(key) as { slug: string }).slug;

/** The scheduler's order for a priced primary-seller scrape: re-key, then title. */
function scrape(trackerId: number, finalKey: string, title: string): void {
  const before = getTrackerById(trackerId)!;
  if (before.normalized_url !== finalKey) updateTrackerNormalizedUrl(trackerId, finalKey);
  adoptScrapedTitle(getTrackerById(trackerId)!, finalKey, title);
}

async function expect301(app: express.Express, from: string, to: string): Promise<void> {
  const page = await request(app).get(`/p/${from}`);
  expect(page.status).toBe(301);
  expect(page.headers.location).toBe(`/p/${to}`);
  const api = await request(app).get(`/api/public/products/${from}`);
  expect(api.status).toBe(301);
  expect(api.headers.location).toBe(`/api/public/products/${to}`);
}

const sitemapSlugs = (xml: string): string[] => [...xml.matchAll(/\/p\/([^<]+)</g)].map(m => m[1]);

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

describe('a short link and its full URL share one public page', () => {
  it('once the short link resolves, its page folds into the full URL page: one page in the sitemap and Deals, and the short slug 301s', async () => {
    const userId = seedOptedInUser();
    const tShort = createTracker({ name: 'Net (my label)', url: SHORT_URL, user_id: userId, threshold_price: 100 });
    const tLong = createTracker({ name: 'Net (other label)', url: LONG_URL, user_id: userId, threshold_price: 100 });
    const shortSlug = slugFor(SHORT_KEY);
    expect(pages()).toHaveLength(2);

    scrape(tShort.id, LONG_KEY, 'Made-up Landing Net');
    scrape(tLong.id, LONG_KEY, 'Made-up Landing Net');
    addNotification(tShort.id, 80, 100);
    addNotification(tLong.id, 85, 100);

    const all = pages();
    expect(all).toHaveLength(1);
    const winner = all[0];
    expect(winner).toMatchObject({ normalized_url: LONG_KEY, product_title: 'Made-up Landing Net', tracker_id: tLong.id });
    expect(winner.slug).toMatch(/^made-up-landing-net-[0-9a-f]{6}$/);

    const app = makeApp();
    expect(sitemapSlugs((await request(app).get('/sitemap.xml')).text)).toEqual([winner.slug]);
    const deals = (await request(app).get('/api/public/deals')).body.entries;
    expect(deals.map((d: { slug: string }) => d.slug)).toEqual([winner.slug]);
    await expect301(app, shortSlug, winner.slug);
    // Both trackers' "public page" links reach it.
    expect(getSlugForTracker(tShort.id, getTrackerById(tShort.id)!.normalized_url)).toBe(winner.slug);
    expect(getSlugForTracker(tLong.id, getTrackerById(tLong.id)!.normalized_url)).toBe(winner.slug);
  });

  it('the full URL page added second still wins (it holds the resolved key), and the page the short link made redirects to it', async () => {
    const userId = seedOptedInUser();
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const tShort = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const longSlug = slugFor(LONG_KEY);
    const shortSlug = slugFor(SHORT_KEY);

    updateTrackerNormalizedUrl(tShort.id, LONG_KEY);

    expect(pages()).toEqual([{ slug: longSlug, normalized_url: LONG_KEY, product_title: null, tracker_id: tLong.id }]);
    await expect301(makeApp(), shortSlug, longSlug);
  });

  it("a folded page's title isn't copied: the winner is named by its own scrape, and every old slug ends at its title slug", async () => {
    const userId = seedOptedInUser();
    const tShort = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const shortKeySlug = slugFor(SHORT_KEY);
    // The short link's page was titled while its tracker still had the short
    // key (a scrape the store didn't redirect), so it has a title slug and a
    // redirect from its key-only slug.
    adoptScrapedTitle(getTrackerById(tShort.id)!, SHORT_KEY, 'Made-up Words From Another Page');
    const shortTitledSlug = slugFor(SHORT_KEY);
    expect(shortTitledSlug).not.toBe(shortKeySlug);
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const longKeySlug = slugFor(LONG_KEY);

    updateTrackerNormalizedUrl(tShort.id, LONG_KEY);
    expect(pages()).toEqual([{ slug: longKeySlug, normalized_url: LONG_KEY, product_title: null, tracker_id: tLong.id }]);

    adoptScrapedTitle(getTrackerById(tShort.id)!, LONG_KEY, 'Made-up Landing Net');
    const winnerSlug = slugFor(LONG_KEY);
    expect(winnerSlug).toMatch(/^made-up-landing-net-[0-9a-f]{6}$/);
    const app = makeApp();
    for (const old of [shortKeySlug, shortTitledSlug, longKeySlug]) await expect301(app, old, winnerSlug);
    expect(sitemapSlugs((await request(app).get('/sitemap.xml')).text)).toEqual([winnerSlug]);
  });

  it('when both pages are titled, the winner keeps its own title and slug', async () => {
    const userId = seedOptedInUser();
    const tShort = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    adoptScrapedTitle(getTrackerById(tShort.id)!, SHORT_KEY, 'Made-up Net (short page read)');
    const shortSlug = slugFor(SHORT_KEY);
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    adoptScrapedTitle(getTrackerById(tLong.id)!, LONG_KEY, 'Made-up Landing Net');
    const longSlug = slugFor(LONG_KEY);

    updateTrackerNormalizedUrl(tShort.id, LONG_KEY);

    expect(pages()).toEqual([{ slug: longSlug, normalized_url: LONG_KEY, product_title: 'Made-up Landing Net', tracker_id: tLong.id }]);
    await expect301(makeApp(), shortSlug, longSlug);
  });

  it("a winner whose tracker was deleted adopts the re-keyed tracker", () => {
    const userId = seedOptedInUser();
    const tShort = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    deleteTracker(tLong.id, userId);
    expect(pages().find(p => p.normalized_url === LONG_KEY)?.tracker_id).toBeNull();

    updateTrackerNormalizedUrl(tShort.id, LONG_KEY);

    expect(pages()).toEqual([expect.objectContaining({ normalized_url: LONG_KEY, tracker_id: tShort.id })]);
  });

  it('a later tracker on the short link gets a fresh page (never the old slug), which folds in again when it resolves', async () => {
    const userId = seedOptedInUser();
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const t1 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const firstShortSlug = slugFor(SHORT_KEY);
    scrape(t1.id, LONG_KEY, 'Made-up Landing Net');
    const winnerSlug = slugFor(LONG_KEY);

    const t2 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const secondShortSlug = slugFor(SHORT_KEY);
    expect(secondShortSlug).not.toBe(firstShortSlug);
    const app = makeApp();
    await expect301(app, firstShortSlug, winnerSlug);

    scrape(t2.id, LONG_KEY, 'Made-up Landing Net');
    expect(pages()).toEqual([expect.objectContaining({ slug: winnerSlug, tracker_id: tLong.id })]);
    await expect301(app, secondShortSlug, winnerSlug);
    await expect301(app, firstShortSlug, winnerSlug);
  });

  it('a page another tracker is still on stays (bound to that tracker) until the last one resolves, then folds', async () => {
    const userId = seedOptedInUser();
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const t1 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const t2 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const shortSlug = slugFor(SHORT_KEY);
    const longSlug = slugFor(LONG_KEY);

    updateTrackerNormalizedUrl(t1.id, LONG_KEY);
    const after = pages();
    expect(after).toHaveLength(2);
    expect(after).toEqual(expect.arrayContaining([
      { slug: shortSlug, normalized_url: SHORT_KEY, product_title: null, tracker_id: t2.id },
      { slug: longSlug, normalized_url: LONG_KEY, product_title: null, tracker_id: tLong.id },
    ]));
    expect(getSlugForTracker(t1.id, LONG_KEY)).toBe(longSlug);
    expect(getSlugForTracker(t2.id, SHORT_KEY)).toBe(shortSlug);

    updateTrackerNormalizedUrl(t2.id, LONG_KEY);
    expect(pages()).toEqual([{ slug: longSlug, normalized_url: LONG_KEY, product_title: null, tracker_id: tLong.id }]);
    await expect301(makeApp(), shortSlug, longSlug);
  });

  it('with no page on the new key yet, a page another tracker is still on stays and this tracker gets a new page', () => {
    const userId = seedOptedInUser();
    const t1 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const t2 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const shortSlug = slugFor(SHORT_KEY);

    updateTrackerNormalizedUrl(t1.id, LONG_KEY);

    expect(pages().find(p => p.slug === shortSlug)).toEqual({ slug: shortSlug, normalized_url: SHORT_KEY, product_title: null, tracker_id: t2.id });
    const fresh = pages().find(p => p.normalized_url === LONG_KEY)!;
    expect(fresh.tracker_id).toBe(t1.id);
    expect(getSlugForTracker(t1.id, LONG_KEY)).toBe(fresh.slug);
  });
});

describe("a key change that isn't the same product (the primary seller swapped to another store)", () => {
  const ONE_URL = 'https://store-one.example/products/made-up-widget';
  const TWO_URL = 'https://store-two.example/products/made-up-gadget';

  it("never folds or moves a page other trackers are still on; it stays, titled and listed, and doesn't redirect", async () => {
    const userId = seedOptedInUser();
    const tA = createTracker({ name: 'Widget', url: ONE_URL, user_id: userId });
    const tC = createTracker({ name: 'Widget', url: ONE_URL, user_id: seedOptedInUser('sam@example.test') });
    const tB = createTracker({ name: 'Gadget', url: TWO_URL, user_id: userId });
    const ONE_KEY = getTrackerById(tA.id)!.normalized_url!;
    const TWO_KEY = getTrackerById(tB.id)!.normalized_url!;
    adoptScrapedTitle(getTrackerById(tA.id)!, ONE_KEY, 'Made-up Widget at Store One');
    adoptScrapedTitle(getTrackerById(tB.id)!, TWO_KEY, 'Made-up Gadget at Store Two');
    const oneSlug = slugFor(ONE_KEY);
    const twoSlug = slugFor(TWO_KEY);

    // A's store-one primary is deleted; store two's seller is promoted and scraped.
    updateTrackerNormalizedUrl(tA.id, TWO_KEY);

    expect(pages().find(p => p.slug === oneSlug)).toEqual(
      { slug: oneSlug, normalized_url: ONE_KEY, product_title: 'Made-up Widget at Store One', tracker_id: tC.id });
    const app = makeApp();
    const page = await request(app).get(`/api/public/products/${oneSlug}`);
    expect(page.status).toBe(200);
    expect(page.body.display_name).toBe('Made-up Widget at Store One');
    expect(sitemapSlugs((await request(app).get('/sitemap.xml')).text).sort()).toEqual([oneSlug, twoSlug].sort());
    expect(getSlugForTracker(tC.id, ONE_KEY)).toBe(oneSlug);
    expect(getSlugForTracker(tA.id, TWO_KEY)).toBe(twoSlug);
  });

  it('a re-key with no page on the new key still just moves the page (no merge)', () => {
    const userId = seedOptedInUser();
    const tShort = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const shortSlug = slugFor(SHORT_KEY);

    updateTrackerNormalizedUrl(tShort.id, LONG_KEY);

    expect(pages()).toEqual([{ slug: shortSlug, normalized_url: LONG_KEY, product_title: null, tracker_id: tShort.id }]);
  });

  it("one wrong final URL onto another product's page folds nothing, and the re-key back leaves the page as it was", async () => {
    const userId = seedOptedInUser();
    const tA = createTracker({ name: 'Widget', url: ONE_URL, user_id: userId });
    const tB = createTracker({ name: 'Gadget', url: TWO_URL, user_id: userId });
    const ONE_KEY = getTrackerById(tA.id)!.normalized_url!;
    const TWO_KEY = getTrackerById(tB.id)!.normalized_url!;
    adoptScrapedTitle(getTrackerById(tA.id)!, ONE_KEY, 'Made-up Widget at Store One');
    adoptScrapedTitle(getTrackerById(tB.id)!, TWO_KEY, 'Made-up Gadget at Store Two');
    const before = pages();
    const oneSlug = slugFor(ONE_KEY);

    updateTrackerNormalizedUrl(tA.id, TWO_KEY); // a transient store redirect onto product B
    expect(pages()).toEqual(before);
    updateTrackerNormalizedUrl(tA.id, ONE_KEY); // and back

    expect(pages()).toEqual(before);
    const app = makeApp();
    expect((await request(app).get(`/api/public/products/${oneSlug}`)).status).toBe(200);
    expect(getSlugForTracker(tA.id, ONE_KEY)).toBe(oneSlug);
  });

  it("a page whose tracker's link isn't a store short link never folds, even on a key another page owns", () => {
    const userId = seedOptedInUser();
    // Same-looking key as a short link's (amazon.com/d/...), but a full URL.
    const tA = createTracker({ name: 'Net', url: 'https://www.amazon.com/d/MadeUpNet1', user_id: userId });
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const before = pages();
    expect(before).toHaveLength(2);

    updateTrackerNormalizedUrl(tA.id, LONG_KEY);

    expect(pages()).toEqual(before);
    expect(pages().find(p => p.normalized_url === LONG_KEY)?.tracker_id).toBe(tLong.id);
  });
});

describe('re-key edge cases', () => {
  it('a tracker whose page folded gets a page again when it later re-keys to a key with no page', () => {
    const userId = seedOptedInUser();
    createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const tShort = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    updateTrackerNormalizedUrl(tShort.id, LONG_KEY);
    expect(pages()).toHaveLength(1);

    updateTrackerNormalizedUrl(tShort.id, 'amazon.com/dp/b0madeup02');

    const fresh = pages().find(p => p.normalized_url === 'amazon.com/dp/b0madeup02');
    expect(fresh?.tracker_id).toBe(tShort.id);
    expect(getSlugForTracker(tShort.id, 'amazon.com/dp/b0madeup02')).toBe(fresh!.slug);
  });

  it('with three trackers on the old key, the page goes to the oldest one left', () => {
    const userId = seedOptedInUser();
    const t1 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const t2 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const t3 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const shortSlug = slugFor(SHORT_KEY);

    updateTrackerNormalizedUrl(t1.id, LONG_KEY);
    expect(pages().find(p => p.slug === shortSlug)?.tracker_id).toBe(t2.id);
    updateTrackerNormalizedUrl(t2.id, LONG_KEY);
    expect(pages().find(p => p.slug === shortSlug)?.tracker_id).toBe(t3.id);
  });

  it('a failure partway through a re-key rolls the whole re-key back', () => {
    const userId = seedOptedInUser();
    createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const tShort = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const db = getDb();
    const redirects = () => db.prepare('SELECT * FROM public_product_slug_redirects ORDER BY old_slug').all();
    const before = { pages: pages(), redirects: redirects() };
    // The fold's redirect insert fails after the tracker update and the page delete.
    db.exec(`CREATE TRIGGER zz_fail_redirect BEFORE INSERT ON public_product_slug_redirects
             BEGIN SELECT RAISE(ABORT, 'made-up failure'); END`);

    expect(() => updateTrackerNormalizedUrl(tShort.id, LONG_KEY)).toThrow(/made-up failure/);

    expect(getTrackerById(tShort.id)!.normalized_url).toBe(SHORT_KEY);
    expect({ pages: pages(), redirects: redirects() }).toEqual(before);
  });
});
