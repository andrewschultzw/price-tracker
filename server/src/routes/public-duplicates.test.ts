import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import {
  createTracker, addNotification, setSetting, getTrackerById, updateTrackerNormalizedUrl,
  getSlugForTracker, deleteTracker, updateTracker,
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

const primarySellerId = (trackerId: number): number =>
  (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(trackerId) as { id: number }).id;

/**
 * The scheduler's order for a priced primary-seller scrape: the seller's
 * price is read on the final page (its page key), then re-key, then title.
 */
function scrape(trackerId: number, finalKey: string, title: string): void {
  getDb().prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?').run(finalKey, primarySellerId(trackerId));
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
    addNotification(tShort.id, 80, 100, null, primarySellerId(tShort.id));
    addNotification(tLong.id, 85, 100, null, primarySellerId(tLong.id));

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

  it('an amzn.eu link folds the same way: its untitled page folds into the European store page on its first read', async () => {
    const userId = seedOptedInUser();
    const EU_URL = 'https://amzn.eu/d/MadeUpEuNet1';
    const DE_URL = 'https://www.amazon.de/dp/B0MADEUPDE';
    const DE_KEY = 'amazon.de/dp/b0madeupde';
    const tDe = createTracker({ name: 'Net (de label)', url: DE_URL, user_id: userId, threshold_price: 100 });
    scrape(tDe.id, DE_KEY, 'Made-up Netz');
    const tEu = createTracker({ name: 'Net (eu label)', url: EU_URL, user_id: userId, threshold_price: 100 });
    const euSlug = slugFor('amzn.eu/d/madeupeunet1');
    expect(pages()).toHaveLength(2);

    scrape(tEu.id, DE_KEY, 'Made-up Netz');

    const all = pages();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ normalized_url: DE_KEY, product_title: 'Made-up Netz', tracker_id: tDe.id });
    await expect301(makeApp(), euSlug, all[0].slug);
    expect(getSlugForTracker(tEu.id, getTrackerById(tEu.id)!.normalized_url)).toBe(all[0].slug);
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

  it('with no page on the new key, the page moves with the first tracker to resolve, and the other uses it once it resolves too', () => {
    const userId = seedOptedInUser();
    const t1 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const t2 = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const shortSlug = slugFor(SHORT_KEY);

    updateTrackerNormalizedUrl(t1.id, LONG_KEY);
    expect(pages()).toEqual([{ slug: shortSlug, normalized_url: LONG_KEY, product_title: null, tracker_id: t1.id }]);

    updateTrackerNormalizedUrl(t2.id, LONG_KEY);
    expect(pages()).toEqual([{ slug: shortSlug, normalized_url: LONG_KEY, product_title: null, tracker_id: t1.id }]);
    expect(getSlugForTracker(t2.id, LONG_KEY)).toBe(shortSlug);
  });
});

describe("a key change that isn't the same product (the primary seller swapped to another store)", () => {
  const ONE_URL = 'https://store-one.example/products/made-up-widget';
  const TWO_URL = 'https://store-two.example/products/made-up-gadget';

  it("onto another product's page, never folds: the page stays, titled, listed and not redirected, as before folding", async () => {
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

    // A lets go of the titled page; it goes to C, still on store one, so it
    // keeps showing store one's product.
    expect(pages().find(p => p.slug === oneSlug)).toEqual(
      { slug: oneSlug, normalized_url: ONE_KEY, product_title: 'Made-up Widget at Store One', tracker_id: tC.id });
    expect(getSlugForTracker(tA.id, TWO_KEY)).toBe(twoSlug);
    const app = makeApp();
    const page = await request(app).get(`/api/public/products/${oneSlug}`);
    expect(page.status).toBe(200);
    expect(page.body.display_name).toBe('Made-up Widget at Store One');
    expect(sitemapSlugs((await request(app).get('/sitemap.xml')).text).sort()).toEqual([oneSlug, twoSlug].sort());
    expect(getSlugForTracker(tC.id, ONE_KEY)).toBe(oneSlug);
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
    // Nothing folds or moves; A lets go of its titled page meanwhile.
    expect(pages()).toEqual(before.map(p => (p.slug === oneSlug ? { ...p, tracker_id: null } : p)));
    updateTrackerNormalizedUrl(tA.id, ONE_KEY); // and back: A takes its page back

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

    // Not folded: the page keeps its key and slug, and A lets go of it (item C).
    expect(pages()).toEqual(before.map(p => (p.tracker_id === tA.id ? { ...p, tracker_id: null } : p)));
    expect(pages().find(p => p.normalized_url === LONG_KEY)?.tracker_id).toBe(tLong.id);
    expect(getSlugForTracker(tA.id, LONG_KEY)).toBe(slugFor(LONG_KEY));
  });
});

describe('which link counts as the short link', () => {
  it("a tracker edited to a different short link doesn't fold the page of the link it had before", async () => {
    const userId = seedOptedInUser();
    const tLong = createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const t = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const shortSlug = slugFor(SHORT_KEY);
    // The user swaps the link for another product's short link. The tracker
    // lets go of the first link's page at once (item C); the page keeps its key.
    updateTracker(t.id, { url: 'https://a.co/d/MadeUpOther9' }, userId);
    expect(pages().find(p => p.slug === shortSlug)?.tracker_id).toBeNull();
    const before = pages();

    updateTrackerNormalizedUrl(t.id, LONG_KEY);

    expect(pages()).toEqual(before);
    expect(pages().find(p => p.normalized_url === LONG_KEY)?.tracker_id).toBe(tLong.id);
    expect((await request(makeApp()).get(`/api/public/products/${shortSlug}`)).status).toBe(200);
  });
});

describe('re-key edge cases', () => {
  const OLD_URL = 'https://store-one.example/products/made-up-kettle';
  const NEW_KEY = 'store-one.example/products/made-up-kettle-2';
  const WRONG_KEY = 'store-one.example/products/made-up-unrelated-thing';

  it('a store moving a product two trackers follow leaves one page (no second page for the new URL)', async () => {
    const userId = seedOptedInUser();
    const tA = createTracker({ name: 'Kettle', url: OLD_URL, user_id: userId });
    const tC = createTracker({ name: 'Kettle', url: OLD_URL, user_id: seedOptedInUser('sam@example.test') });

    scrape(tA.id, NEW_KEY, 'Made-up Kettle');
    scrape(tC.id, NEW_KEY, 'Made-up Kettle');

    const all = pages();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ normalized_url: NEW_KEY, product_title: 'Made-up Kettle' });
    expect(sitemapSlugs((await request(makeApp()).get('/sitemap.xml')).text)).toEqual([all[0].slug]);
  });

  it('a tracker with no page of its own that bounces off a wrong URL and back makes no stray page', async () => {
    const userId = seedOptedInUser();
    const tC = createTracker({ name: 'Kettle', url: OLD_URL, user_id: userId });
    const tA = createTracker({ name: 'Kettle', url: OLD_URL, user_id: seedOptedInUser('sam@example.test') });
    const OLD_KEY = getTrackerById(tC.id)!.normalized_url!;

    scrape(tA.id, WRONG_KEY, 'Made-up Unrelated Thing');
    scrape(tA.id, OLD_KEY, 'Made-up Kettle');
    scrape(tC.id, OLD_KEY, 'Made-up Kettle');

    const all = pages();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ normalized_url: OLD_KEY, product_title: 'Made-up Kettle', tracker_id: tC.id });
    const sitemap = sitemapSlugs((await request(makeApp()).get('/sitemap.xml')).text);
    expect(sitemap).toEqual([all[0].slug]);
    expect(sitemap.join(' ')).not.toMatch(/unrelated/);
  });

  it('with three trackers on the short key, the deferred page goes to the oldest one left', () => {
    const userId = seedOptedInUser();
    createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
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
