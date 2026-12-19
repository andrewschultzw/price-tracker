import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { logger } from '../logger.js';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { createTracker } from './queries.js';
import publicProductRoutes, { publicPageRedirect, sitemapHandler } from '../routes/public-products.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/**
 * Migration v36: a short link's page whose tracker resolved to a full URL
 * another page already owned kept the short key, so the product had two
 * pages. v36 folds each into the page that owns the key, as a re-key now
 * does. Made-up users, stores and products only.
 */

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
  return app;
}

type PageRow = { slug: string; normalized_url: string; product_title: string | null; tracker_id: number | null };
const pages = (): PageRow[] =>
  getDb().prepare('SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs ORDER BY created_at, slug').all() as PageRow[];
const slugFor = (key: string): string =>
  (getDb().prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(key) as { slug: string }).slug;

/**
 * Two pages for one product as the old re-key left them: the short link's
 * tracker now has the full key, its page kept the short one. Titles as given.
 */
function seedDuplicate(titles: { short: string | null; long: string | null }): { tShort: number; tLong: number } {
  const db = getDb();
  const userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
  ).run().lastInsertRowid);
  const tShort = createTracker({ name: 'Net (my label)', url: SHORT_URL, user_id: userId }).id;
  const tLong = createTracker({ name: 'Net (other label)', url: LONG_URL, user_id: userId }).id;
  db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(LONG_KEY, tShort);
  const title = db.prepare('UPDATE public_product_slugs SET product_title = ? WHERE normalized_url = ?');
  title.run(titles.short, SHORT_KEY);
  title.run(titles.long, LONG_KEY);
  db.prepare('DELETE FROM schema_migrations WHERE version = 36').run();
  return { tShort, tLong };
}

async function expect301(app: express.Express, from: string, to: string): Promise<void> {
  const res = await request(app).get(`/p/${from}`);
  expect(res.status).toBe(301);
  expect(res.headers.location).toBe(`/p/${to}`);
}

describe('migration v36: duplicate public pages folded into one', () => {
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

  it('folds the short page into the full URL page: one page in the sitemap, and the short slug 301s', async () => {
    const { tLong } = seedDuplicate({ short: 'Made-up Landing Net', long: 'Made-up Landing Net' });
    const shortSlug = slugFor(SHORT_KEY);
    const longSlug = slugFor(LONG_KEY);
    const app = makeApp();
    expect((await request(app).get('/sitemap.xml')).text).toContain(shortSlug);

    runMigrations();

    expect(pages()).toEqual([{ slug: longSlug, normalized_url: LONG_KEY, product_title: 'Made-up Landing Net', tracker_id: tLong }]);
    const sitemap = (await request(app).get('/sitemap.xml')).text;
    expect(sitemap).toContain(`/p/${longSlug}<`);
    expect(sitemap).not.toContain(shortSlug);
    await expect301(app, shortSlug, longSlug);
  });

  it("an untitled winner stays untitled (the folded page's title isn't copied) and the short slug 301s to it", async () => {
    const { tLong } = seedDuplicate({ short: 'Made-up Landing Net', long: null });
    const shortSlug = slugFor(SHORT_KEY);
    const longSlug = slugFor(LONG_KEY);

    runMigrations();

    expect(pages()).toEqual([{ slug: longSlug, normalized_url: LONG_KEY, product_title: null, tracker_id: tLong }]);
    await expect301(makeApp(), shortSlug, longSlug);
  });

  it('leaves a stale page alone while another tracker is still on its key', () => {
    const { tShort } = seedDuplicate({ short: 'Made-up Landing Net', long: 'Made-up Landing Net' });
    const db = getDb();
    const userId = (db.prepare('SELECT user_id FROM trackers WHERE id = ?').get(tShort) as { user_id: number }).user_id;
    const other = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    const before = pages();

    runMigrations();

    const after = pages();
    expect(after).toHaveLength(2);
    expect(after.find(p => p.normalized_url === SHORT_KEY)).toEqual({ ...before.find(p => p.normalized_url === SHORT_KEY)!, tracker_id: other.id });
  });

  it('running it again changes nothing', () => {
    seedDuplicate({ short: null, long: 'Made-up Landing Net' });
    runMigrations();
    const db = getDb();
    const once = { pages: pages(), redirects: db.prepare('SELECT * FROM public_product_slug_redirects ORDER BY old_slug').all() };
    db.prepare('DELETE FROM schema_migrations WHERE version = 36').run();
    runMigrations();
    expect({ pages: pages(), redirects: db.prepare('SELECT * FROM public_product_slug_redirects ORDER BY old_slug').all() }).toEqual(once);
  });

  it('leaves alone pages on their tracker\'s key and pages with no tracker', () => {
    const db = getDb();
    const userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
    createTracker({ name: 'Net', url: LONG_URL, user_id: userId });
    const gone = createTracker({ name: 'Net', url: SHORT_URL, user_id: userId });
    db.prepare('DELETE FROM trackers WHERE id = ?').run(gone.id);
    const before = pages();
    expect(before).toHaveLength(2);
    db.prepare('DELETE FROM schema_migrations WHERE version = 36').run();

    runMigrations();

    expect(pages()).toEqual(before);
  });

  it("never folds a stale page when its tracker's link isn't a store short link; the tracker lets go of it", () => {
    const db = getDb();
    const userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
    const one = createTracker({ name: 'Widget', url: 'https://store-one.example/products/made-up-widget', user_id: userId });
    createTracker({ name: 'Gadget', url: LONG_URL, user_id: userId });
    // A seller swap (or a wrong final URL) left it on another product's key.
    db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(LONG_KEY, one.id);
    db.prepare('DELETE FROM schema_migrations WHERE version = 36').run();
    const before = pages();

    runMigrations();

    expect(pages()).toEqual(before.map(p => (p.tracker_id === one.id ? { ...p, tracker_id: null } : p)));
    expect(db.prepare('SELECT COUNT(*) AS n FROM public_product_slug_redirects').get()).toEqual({ n: 0 });
  });

  it("a titled page an older build left bound to a tracker on another product is let go of on the next start, and the tracker gets its own page", () => {
    const db = getDb();
    const userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
    const one = createTracker({ name: 'Widget', url: 'https://store-one.example/products/made-up-widget', user_id: userId });
    const oneKey = 'store-one.example/products/made-up-widget';
    db.prepare('UPDATE public_product_slugs SET product_title = ? WHERE normalized_url = ?').run('Made-up Widget', oneKey);
    // As an older build left it: a seller swap re-keyed the tracker; the titled page stayed bound.
    db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run('store-two.example/products/made-up-other', one.id);
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 36').get()).toBeTruthy();
    const warn = vi.spyOn(logger, 'warn');

    runMigrations();

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ released: 1, folded: 0, moved: 0 }), expect.any(String));
    warn.mockRestore();
    expect(pages()).toEqual([
      expect.objectContaining({ normalized_url: oneKey, product_title: 'Made-up Widget', tracker_id: null }),
      expect.objectContaining({ normalized_url: 'store-two.example/products/made-up-other', product_title: null, tracker_id: one.id }),
    ]);
    const once = pages();
    runMigrations();
    expect(pages()).toEqual(once);
  });

  it('a duplicate an older build left after v36 ran is folded on the next start, with row 36 still recorded', async () => {
    seedDuplicate({ short: null, long: 'Made-up Landing Net' });
    runMigrations();
    expect(pages()).toHaveLength(1);
    const longSlug = slugFor(LONG_KEY);
    // The older build: a new short-link tracker resolves, and its page is left behind.
    const db = getDb();
    const userId = (db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number }).id;
    const again = createTracker({ name: 'Net', url: 'https://a.co/d/MadeUpNet2', user_id: userId });
    const leftSlug = slugFor('amazon.com/d/madeupnet2');
    db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(LONG_KEY, again.id);
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 36').get()).toBeTruthy();

    runMigrations();

    expect(pages().map(p => p.slug)).toEqual([longSlug]);
    await expect301(makeApp(), leftSlug, longSlug);
  });
});
