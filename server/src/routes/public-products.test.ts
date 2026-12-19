import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import {
  createSlugForUrl,
  createTracker,
  addPriceRecord,
  addNotification,
  setSetting,
} from '../db/queries.js';
import publicProductRoutes, { sitemapHandler } from './public-products.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'A', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

/** The tracker's primary seller: the one its prices and alerts are read on. */
function primarySellerId(trackerId: number): number {
  return (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(trackerId) as { id: number }).id;
}

/** As if a scrape had read the product's title from the store's page. */
function giveTitle(normalizedUrl: string | null, title: string): void {
  getDb().prepare('UPDATE public_product_slugs SET product_title = ? WHERE normalized_url = ?').run(title, normalizedUrl);
}

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  // No auth middleware — public routes are mounted bare on purpose.
  app.use('/api/public', publicProductRoutes);
  app.get('/sitemap.xml', sitemapHandler);
  return app;
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
});

describe('GET /api/public/products/:slug', () => {
  it('returns 404 for unknown slug', async () => {
    const res = await request(makeApp()).get('/api/public/products/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Product not found');
  });

  it('names a page with no scraped title by its store only: never the tracker name or the product id', async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({ name: 'Amazon Product B0EXAMPLE1', url: 'https://amazon.com/dp/B0EXAMPLE1', user_id: userId });
    const slug = createSlugForUrl(t.normalized_url)!.slug;
    const res = await request(makeApp()).get(`/api/public/products/${slug}`);
    expect(res.status).toBe(200);
    expect(res.body.display_name).toBe('Amazon product');
  });

  it('returns the expected shape on a known slug', async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({
      name: 'Sample Product',
      url: 'https://amazon.com/dp/B0SAMPLE',
      user_id: userId,
    });
    const sellerId = primarySellerId(t.id);
    getDb().prepare(`UPDATE tracker_urls SET last_price = 99 WHERE id = ?`).run(sellerId);
    addPriceRecord(t.id, 100, 'USD', sellerId, 'json-ld');
    addPriceRecord(t.id, 99, 'USD', sellerId, 'json-ld');

    const created = createSlugForUrl(t.normalized_url);
    getDb().prepare(`UPDATE public_product_slugs SET product_title = 'Made-up Sample Product' WHERE slug = ?`).run(created!.slug);
    const res = await request(makeApp()).get(`/api/public/products/${created!.slug}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      slug: created!.slug,
      display_name: 'Made-up Sample Product',
      normalized_url: 'amazon.com/dp/b0sample',
      lowest_current_price: 99,
      lowest_ever_price: 99,
      sample_count: 2,
    });
    expect(typeof res.body.first_observed).toBe('string');
    expect(Array.isArray(res.body.price_history)).toBe(true);
    // Each history row has shape { date, price }
    if (res.body.price_history.length > 0) {
      expect(res.body.price_history[0]).toHaveProperty('date');
      expect(res.body.price_history[0]).toHaveProperty('price');
    }
  });

  it('never shows an Amazon list id or affiliate link id, even from an old stored key', async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({
      name: 'Shared Widget',
      url: 'https://www.amazon.com/hz/wishlist/ls?colid=FAKELIST&coliid=IFAKE&linkId=fakelink&tag=fake-20',
      user_id: userId,
    });
    // A pre-v24 page whose stored key still carries the share parameters.
    getDb().prepare(
      `INSERT INTO public_product_slugs (slug, normalized_url, display_name, created_at)
       VALUES ('old-shared-widget', 'amazon.com/hz/wishlist/ls?colid=FAKELIST&coliid=IFAKE&linkid=fakelink', 'Shared Widget', 1)`,
    ).run();
    for (const slug of ['old-shared-widget', createSlugForUrl(t.normalized_url)!.slug]) {
      const res = await request(makeApp()).get(`/api/public/products/${slug}`);
      expect(res.status).toBe(200);
      expect(res.text).not.toMatch(/FAKELIST|IFAKE|fakelink|fake-20|colid|linkid/i);
    }
  });

  it("never shows the owner's affiliate, click or subscriber ids, even from an old stored key", async () => {
    // Made-up ids: this repo is public.
    const userId = seedUser('a@x.com');
    const t = createTracker({
      name: 'Listed Widget',
      url: 'https://www.ebay.com/itm/123456789012?mkcid=1&siteid=0&campid=5330000000&customid=fakeowner&mkevt=1&mc_eid=FAKESUB&gclid=FAKECLICK',
      user_id: userId,
    });
    expect(t.normalized_url).toBe('ebay.com/itm/123456789012?siteid=0');
    const created = createSlugForUrl(t.normalized_url, t.id)!;
    // A tracker keyed before these ids were stripped (its next scrape re-keys it).
    getDb().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(
      'ebay.com/itm/123456789012?campid=5330000000&customid=fakeowner&gclid=FAKECLICK&mc_eid=FAKESUB&mkcid=1&mkevt=1&siteid=0', t.id,
    );
    const res = await request(makeApp()).get(`/api/public/products/${created.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.normalized_url).toBe('ebay.com/itm/123456789012?siteid=0');
    expect(res.body.product_url).toBe('https://www.ebay.com/itm/123456789012?siteid=0');
    expect(res.text).not.toMatch(/5330000000|fakeowner|FAKESUB|FAKECLICK|campid|customid|mc_eid|gclid|mkcid|mkevt/i);
  });

  it("gives a clickable product_url: the store's own link, cleaned, path case kept", async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({
      name: 'Cased Widget',
      url: 'https://www.shop.example.com/Products/Widget-ABC?utm_source=feed&color=Red#reviews',
      user_id: userId,
    });
    const created = createSlugForUrl(t.normalized_url, t.id);
    const res = await request(makeApp()).get(`/api/public/products/${created!.slug}`);
    expect(res.body.product_url).toBe('https://www.shop.example.com/Products/Widget-ABC?color=Red');
    expect(res.text).not.toContain('utm_source');
  });

  it('product_url for a page whose tracker was deleted comes from a tracker with the same key', async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({ name: 'Loose Widget', url: 'https://shop.example.com/Item/77', user_id: userId });
    const created = createSlugForUrl(t.normalized_url, t.id);
    createTracker({ name: 'Same Widget', url: 'https://www.shop.example.com/Item/77?utm_medium=x', user_id: userId });
    getDb().prepare('DELETE FROM trackers WHERE id = ?').run(t.id);

    const res = await request(makeApp()).get(`/api/public/products/${created!.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.product_url).toBe('https://www.shop.example.com/Item/77');
  });

  it("re-keyed after a redirect: product_url is null, never the URL the user typed", async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({ name: 'Wrapped Widget', url: 'https://click.mail.example/c?qs=TOKEN123', user_id: userId });
    const created = createSlugForUrl(t.normalized_url, t.id);
    getDb().prepare(`UPDATE trackers SET normalized_url = 'shop.example.com/item/77' WHERE id = ?`).run(t.id);
    getDb().prepare(`UPDATE public_product_slugs SET normalized_url = 'shop.example.com/item/77' WHERE slug = ?`).run(created!.slug);

    const res = await request(makeApp()).get(`/api/public/products/${created!.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.product_url).toBeNull();
    expect(res.text).not.toContain('TOKEN123');
  });

  it('follows its tracker after the tracker is re-keyed', async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({ name: 'Moved Widget', url: 'https://shop.example.com/old', user_id: userId });
    const created = createSlugForUrl(t.normalized_url, t.id);
    // As the scrape that re-keyed it: the seller's price was read on the new page.
    const sellerId = primarySellerId(t.id);
    getDb().prepare(`UPDATE trackers SET normalized_url = 'shop.example.com/new', last_price = 42 WHERE id = ?`).run(t.id);
    getDb().prepare(`UPDATE tracker_urls SET page_key = 'shop.example.com/new', last_price = 42 WHERE id = ?`).run(sellerId);
    addPriceRecord(t.id, 42, 'USD', sellerId, 'json-ld');

    const res = await request(makeApp()).get(`/api/public/products/${created!.slug}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ normalized_url: 'shop.example.com/new', lowest_current_price: 42, sample_count: 1 });
  });

  it('does NOT require auth — no Cookie / no Authorization / no X-API-Key still works', async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({
      name: 'Anon Test',
      url: 'https://amazon.com/dp/B0ANON',
      user_id: userId,
    });
    const created = createSlugForUrl(t.normalized_url);
    // Note: NO `.set('Cookie')`, NO `.set('Authorization')`, NO `.set('X-API-Key')`.
    const res = await request(makeApp())
      .get(`/api/public/products/${created!.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.slug).toBe(created!.slug);
  });

  it('sets a 15-minute Cache-Control header for SEO/CDN smoothing', async () => {
    const userId = seedUser('a@x.com');
    const t = createTracker({
      name: 'Cached',
      url: 'https://amazon.com/dp/B0CACHE',
      user_id: userId,
    });
    const created = createSlugForUrl(t.normalized_url);
    const res = await request(makeApp()).get(`/api/public/products/${created!.slug}`);
    expect(res.headers['cache-control']).toMatch(/max-age=900/);
    expect(res.headers['cache-control']).toMatch(/s-maxage=900/);
    expect(res.headers['cache-control']).toMatch(/public/);
  });
});

describe('GET /api/public/deals', () => {
  it('returns 200 with empty entries when no users are opted in', async () => {
    const res = await request(makeApp()).get('/api/public/deals');
    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual([]);
    expect(typeof res.body.generated_at).toBe('string');
    expect(() => new Date(res.body.generated_at).toISOString()).not.toThrow();
  });

  it('returns the expected shape when an opted-in user has a recent threshold-beating notification', async () => {
    const userId = seedUser('a@x.com');
    setSetting('share_in_deal_feed', 'true', userId);
    const t = createTracker({
      name: 'Deal Sample (my own label)',
      url: 'https://amazon.com/dp/B0DEAL',
      user_id: userId,
    });
    giveTitle(t.normalized_url, 'Made-up Deal Sample');
    addNotification(t.id, 80, 100, null, primarySellerId(t.id));

    const res = await request(makeApp()).get('/api/public/deals');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.entries)).toBe(true);
    expect(res.body.entries).toHaveLength(1);
    const e = res.body.entries[0];
    expect(e).toMatchObject({
      display_name: 'Made-up Deal Sample',
      current_price: 80,
      threshold_price: 100,
      normalized_url: 'amazon.com/dp/b0deal',
    });
    expect(typeof e.slug).toBe('string');
    expect(e.slug.length).toBeGreaterThan(0);
    expect(typeof e.drop_pct).toBe('number');
    expect(e.drop_pct).toBeCloseTo(0.2, 5);
    expect(typeof e.hours_ago).toBe('number');
  });

  it('sets a 5-minute Cache-Control header', async () => {
    const res = await request(makeApp()).get('/api/public/deals');
    expect(res.headers['cache-control']).toMatch(/max-age=300/);
    expect(res.headers['cache-control']).toMatch(/s-maxage=300/);
    expect(res.headers['cache-control']).toMatch(/public/);
  });

  it('does NOT require auth — no Cookie / no Authorization / no X-API-Key still works', async () => {
    const res = await request(makeApp()).get('/api/public/deals');
    // No `.set('Cookie')`, no `.set('Authorization')`, no `.set('X-API-Key')`.
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.entries)).toBe(true);
  });

  it('does not leak user_id, tracker_id, or any user-identifying fields', async () => {
    const userId = seedUser('a@x.com');
    setSetting('share_in_deal_feed', 'true', userId);
    const t = createTracker({
      name: 'Privacy Sample (my own label)',
      url: 'https://amazon.com/dp/B0PRIV',
      user_id: userId,
    });
    giveTitle(t.normalized_url, 'Made-up Privacy Sample');
    addNotification(t.id, 50, 100, null, primarySellerId(t.id));
    const res = await request(makeApp()).get('/api/public/deals');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('my own label');
    const e = res.body.entries[0];
    expect(e).not.toHaveProperty('user_id');
    expect(e).not.toHaveProperty('tracker_id');
    expect(e).not.toHaveProperty('email');
    expect(e).not.toHaveProperty('display_name_user');
  });
});

describe('GET /sitemap.xml', () => {
  it('returns text/xml with every titled page and a 1-hour cache header', async () => {
    const userId = seedUser('a@x.com');
    const t1 = createTracker({ name: 'P1', url: 'https://amazon.com/dp/B01', user_id: userId });
    const t2 = createTracker({ name: 'P2', url: 'https://amazon.com/dp/B02', user_id: userId });
    createTracker({ name: 'P3, no title yet', url: 'https://amazon.com/dp/B03', user_id: userId });
    giveTitle(t1.normalized_url, 'Made-up Product One');
    giveTitle(t2.normalized_url, 'Made-up Product Two');

    const res = await request(makeApp()).get('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/xml/);
    expect(res.headers['cache-control']).toMatch(/max-age=3600/);
    expect(res.text).toMatch(/<\?xml /);
    expect(res.text).toMatch(/<urlset /);
    // Both slugs should appear as <loc>https://prices.schultzsolutions.tech/p/...</loc>
    expect(res.text).toMatch(/https:\/\/prices\.schultzsolutions\.tech\/p\//);
    // 1 static (/deals) + 2 product slugs = 3
    const locCount = (res.text.match(/<loc>/g) || []).length;
    expect(locCount).toBe(3);
    expect(res.text).toMatch(/https:\/\/prices\.schultzsolutions\.tech\/deals</);
  });

  it('returns a valid sitemap with the static /deals entry when there are no slugs', async () => {
    const res = await request(makeApp()).get('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<urlset/);
    expect(res.text).toMatch(/<\/urlset>/);
    // Even with zero slugs, /deals is always present.
    expect((res.text.match(/<url>/g) || []).length).toBe(1);
    expect(res.text).toMatch(/https:\/\/prices\.schultzsolutions\.tech\/deals</);
  });
});
