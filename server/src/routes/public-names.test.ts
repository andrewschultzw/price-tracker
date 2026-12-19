import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createTracker, addNotification, setSetting, getTrackerById, updateTrackerNormalizedUrl } from '../db/queries.js';
import { adoptScrapedTitle } from '../db/tracker-title.js';
import publicProductRoutes, { publicPageRedirect, sitemapHandler } from './public-products.js';
import { initSettingsCrypto, _resetForTests as resetCrypto, slugRedirectKey } from '../crypto/settings-crypto.js';

// A public page names a product only by the title a scrape read from the
// store, never by a user's tracker name (their own label, which can hold
// private notes). Made-up users, stores and labels only: this repo is public.

const URL = 'https://shop.example/products/made-up-rod';
const KEY = 'shop.example/products/made-up-rod';
const LABEL = 'Made-up Rod (Dad) [truck/termination]';
const PRIVATE_WORDS = /dad|truck|termination/i;

function makeApp(): express.Express {
  const app = express();
  app.use('/api/public', publicProductRoutes);
  app.get('/sitemap.xml', sitemapHandler);
  app.get('/p/:slug', publicPageRedirect);
  app.get('*', (_req, res) => { res.send('the client app'); });
  return app;
}

function seedOptedInUser(): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
  ).run().lastInsertRowid);
  setSetting('share_in_deal_feed', 'true', id);
  return id;
}

/** An alert on the tracker's primary seller, as the scheduler records it. */
const alertOnPrimary = (trackerId: number, price: number, threshold: number): void => {
  const seller = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(trackerId) as { id: number };
  addNotification(trackerId, price, threshold, null, seller.id);
};

const pageSlug = (): string =>
  (getDb().prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(KEY) as { slug: string }).slug;

/** Everything the public can read about this product, as one string. */
async function publicSurfaces(app: express.Express, slug: string): Promise<string> {
  const page = await request(app).get(`/api/public/products/${slug}`);
  const deals = await request(app).get('/api/public/deals');
  const sitemap = await request(app).get('/sitemap.xml');
  return JSON.stringify(page.body) + JSON.stringify(deals.body) + sitemap.text + slug;
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
});

describe('public pages show product-level names only', () => {
  it("a tracker's own name is on no public surface: not the slug, the page, the deals feed or the sitemap", async () => {
    const userId = seedOptedInUser();
    const t = createTracker({ name: LABEL, url: URL, user_id: userId, threshold_price: 100 });
    alertOnPrimary(t.id, 80, 100);
    const app = makeApp();
    const slug = pageSlug();

    expect(slug).not.toMatch(PRIVATE_WORDS);
    expect(slug).not.toMatch(/made-up|rod/);
    expect(await publicSurfaces(app, slug)).not.toMatch(PRIVATE_WORDS);
  });

  it('until a title is scraped, the page says "<Store> product" and stays off the deals feed and the sitemap', async () => {
    const userId = seedOptedInUser();
    const t = createTracker({ name: LABEL, url: URL, user_id: userId, threshold_price: 100 });
    alertOnPrimary(t.id, 80, 100);
    const app = makeApp();
    const slug = pageSlug();

    const page = await request(app).get(`/api/public/products/${slug}`);
    expect(page.status).toBe(200);
    expect(page.body.display_name).toBe('shop.example product');
    expect((await request(app).get('/api/public/deals')).body.entries).toEqual([]);
    expect((await request(app).get('/sitemap.xml')).text).not.toContain(slug);
  });

  it("the scraped title names the page everywhere, and the page's slug moves to it once, with a 301 from the old", async () => {
    const userId = seedOptedInUser();
    const t = createTracker({ name: LABEL, url: URL, user_id: userId, threshold_price: 100 });
    alertOnPrimary(t.id, 80, 100);
    const app = makeApp();
    const oldSlug = pageSlug();

    adoptScrapedTitle(t, KEY, 'Made-up Spinning Rod 7ft');
    const slug = pageSlug();
    expect(slug).toMatch(/^made-up-spinning-rod-7ft-[0-9a-f]{6}$/);

    const page = await request(app).get(`/api/public/products/${slug}`);
    expect(page.body).toMatchObject({ slug, display_name: 'Made-up Spinning Rod 7ft' });
    const deals = (await request(app).get('/api/public/deals')).body.entries;
    expect(deals).toEqual([expect.objectContaining({ slug, display_name: 'Made-up Spinning Rod 7ft' })]);
    const sitemap = (await request(app).get('/sitemap.xml')).text;
    expect(sitemap).toContain(`/p/${slug}<`);
    expect(sitemap).not.toContain(oldSlug);
    expect(await publicSurfaces(app, slug)).not.toMatch(PRIVATE_WORDS);

    // The old slug moved for good: the page link and the API both say so.
    const oldPage = await request(app).get(`/p/${oldSlug}`);
    expect(oldPage.status).toBe(301);
    expect(oldPage.headers.location).toBe(`/p/${slug}`);
    const oldApi = await request(app).get(`/api/public/products/${oldSlug}`);
    expect(oldApi.status).toBe(301);
    expect(oldApi.headers.location).toBe(`/api/public/products/${slug}`);
    // A current slug is the client app, as before.
    expect((await request(app).get(`/p/${slug}`)).text).toBe('the client app');

    // A later, different title updates the name; the slug stays put.
    adoptScrapedTitle(t, KEY, 'Made-up Spinning Rod, 7 ft');
    expect(pageSlug()).toBe(slug);
    expect((await request(app).get(`/api/public/products/${slug}`)).body.display_name).toBe('Made-up Spinning Rod, 7 ft');
  });

  it("renaming the tracker never reaches the public page", async () => {
    const userId = seedOptedInUser();
    const t = createTracker({ name: 'Made-up Rod', url: URL, user_id: userId });
    adoptScrapedTitle(t, KEY, 'Made-up Spinning Rod 7ft');
    getDb().prepare('UPDATE trackers SET name = ? WHERE id = ?').run(LABEL, t.id);
    const app = makeApp();
    expect(await publicSurfaces(app, pageSlug())).not.toMatch(PRIVATE_WORDS);
  });

  it('an unknown slug is still a 404 (the API) or the client app (the page)', async () => {
    const app = makeApp();
    expect((await request(app).get('/api/public/products/made-up-nothing')).status).toBe(404);
    expect((await request(app).get('/p/made-up-nothing')).text).toBe('the client app');
  });

  it("a new page never takes a slug an old link still redirects from (a short link's key moved on)", async () => {
    const SHORT = 'https://shop.example/s/made-up-short';
    const SHORT_KEY = 'shop.example/s/made-up-short';
    const LONG_KEY = 'shop.example/products/made-up-landing-net';
    const userId = seedOptedInUser();
    // User 1's short link: the scrape follows it to the long URL, re-keys the
    // page, and names it, leaving a redirect from the short key's slug.
    const t1 = createTracker({ name: 'Net (my label)', url: SHORT, user_id: userId, threshold_price: 100 });
    const firstSlug = (getDb().prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(SHORT_KEY) as { slug: string }).slug;
    updateTrackerNormalizedUrl(t1.id, LONG_KEY);
    adoptScrapedTitle(getTrackerById(t1.id)!, LONG_KEY, 'Made-up Landing Net');
    const app = makeApp();
    const titledSlug = (await request(app).get(`/p/${firstSlug}`)).headers.location?.replace('/p/', '');
    expect(titledSlug).toMatch(/^made-up-landing-net-[0-9a-f]{6}$/);

    // User 2 adds the same short link: the short key has no page now.
    const t2 = createTracker({ name: 'Net (other label)', url: SHORT, user_id: userId, threshold_price: 100 });
    const second = getDb().prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(SHORT_KEY) as { slug: string };
    expect(second.slug).not.toBe(firstSlug);
    // The old link still reaches the first page; the new page answers at its own slug.
    expect((await request(app).get(`/p/${firstSlug}`)).headers.location).toBe(`/p/${titledSlug}`);
    expect((await request(app).get(`/p/${second.slug}`)).text).toBe('the client app');
    expect((await request(app).get(`/api/public/products/${second.slug}`)).status).toBe(200);
    // Its own title can still name it (no clash with the old redirect).
    expect(() => adoptScrapedTitle(getTrackerById(t2.id)!, SHORT_KEY, 'Made-up Landing Net')).not.toThrow();
  });

  it('where a live page and an old link already share a slug, the live page wins and its title still lands', async () => {
    const userId = seedOptedInUser();
    const t = createTracker({ name: LABEL, url: URL, user_id: userId, threshold_price: 100 });
    const live = pageSlug();
    // A clash written before new pages skipped old slugs.
    getDb().prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 0)')
      .run(slugRedirectKey(live), 'made-up-elsewhere-abcdef');
    const app = makeApp();
    expect((await request(app).get(`/p/${live}`)).text).toBe('the client app');
    expect((await request(app).get(`/api/public/products/${live}`)).status).toBe(200);

    adoptScrapedTitle(getTrackerById(t.id)!, KEY, 'Made-up Spinning Rod');
    const titled = pageSlug();
    expect(titled).toMatch(/^made-up-spinning-rod-[0-9a-f]{6}$/);
    expect((await request(app).get(`/p/${live}`)).headers.location).toBe(`/p/${titled}`);
  });
});
