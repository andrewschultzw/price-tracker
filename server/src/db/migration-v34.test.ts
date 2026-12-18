import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { addNotification, createTracker, setSetting } from './queries.js';
import publicProductRoutes, { publicPageRedirect, sitemapHandler } from '../routes/public-products.js';
import { initSettingsCrypto, _resetForTests as resetCrypto, slugRedirectKey } from '../crypto/settings-crypto.js';
import { untitledSlug } from '../lib/public-name.js';

/**
 * Migration v34: public pages stop carrying users' tracker names. A page
 * made before it has a slug and a display_name taken from a user's label.
 * Made-up users, stores and labels only.
 */

const KEY = 'shop.example/products/made-up-rod';
const OLD_SLUG = 'made-up-rod-dad-truck-a1b2c3';

function makeApp(): express.Express {
  const app = express();
  app.use('/api/public', publicProductRoutes);
  app.get('/sitemap.xml', sitemapHandler);
  app.get('/p/:slug', publicPageRedirect);
  return app;
}

/** The database as it was before v34: a label-bearing page, no product_title. */
function rollBackToV33(): void {
  const db = getDb();
  db.exec('DROP TABLE public_product_slug_redirects');
  db.exec('ALTER TABLE public_product_slugs DROP COLUMN product_title');
  db.prepare('DELETE FROM schema_migrations WHERE version = 34').run();
}

describe('migration v34: public pages named by scraped titles only', () => {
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

  function seedLabelledPage(): number {
    const db = getDb();
    const userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
    setSetting('share_in_deal_feed', 'true', userId);
    const t = createTracker({ name: 'Made-up Rod (Dad) [truck]', url: `https://${KEY}`, user_id: userId, threshold_price: 100 });
    addNotification(t.id, 80, 100);
    rollBackToV33();
    // As v13 made pages: the slug and display_name from the tracker's name.
    db.prepare('UPDATE public_product_slugs SET slug = ?, display_name = ? WHERE normalized_url = ?')
      .run(OLD_SLUG, 'Made-up Rod (Dad) [truck]', KEY);
    return t.id;
  }

  it("moves a label-bearing page to a key-only slug, empties the stored name, and redirects the old slug", async () => {
    seedLabelledPage();
    runMigrations();

    const db = getDb();
    const page = db.prepare('SELECT slug, display_name, product_title FROM public_product_slugs WHERE normalized_url = ?').get(KEY) as
      { slug: string; display_name: string; product_title: string | null };
    expect(page.slug).toMatch(/^[0-9a-f]{12}$/);
    expect(page).toMatchObject({ display_name: '', product_title: null });
    expect(db.prepare('SELECT slug FROM public_product_slug_redirects WHERE old_slug = ?').get(slugRedirectKey(OLD_SLUG))).toEqual({ slug: page.slug });
    expect(db.prepare('SELECT 1 FROM public_product_slug_redirects WHERE old_slug = ?').get(OLD_SLUG)).toBeUndefined();

    // The old link lands on a page that no longer shows the label.
    const app = makeApp();
    const moved = await request(app).get(`/p/${OLD_SLUG}`);
    expect(moved.status).toBe(301);
    expect(moved.headers.location).toBe(`/p/${page.slug}`);
    const shown = await request(app).get(`/api/public/products/${OLD_SLUG}`).redirects(1);
    expect(shown.status).toBe(200);
    expect(shown.body.display_name).toBe('shop.example product');
    expect(JSON.stringify(shown.body)).not.toMatch(/dad|truck/i);
    // Not listed anywhere until a title is scraped.
    expect((await request(app).get('/api/public/deals')).body.entries).toEqual([]);
    expect((await request(app).get('/sitemap.xml')).text).not.toMatch(/\/p\/[^<]/);
  });

  it('moves every label-bearing page to its own slug and leaves a key-only page alone', async () => {
    const db = getDb();
    const owner = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
    createTracker({ name: 'Made-up Rod (Dad) [truck]', url: `https://${KEY}`, user_id: owner });
    const reel = createTracker({ name: 'Reel (my label)', url: 'https://shop.example/products/made-up-reel', user_id: owner });
    const net = createTracker({ name: 'Net (my label)', url: 'https://shop.example/products/made-up-net', user_id: owner });
    rollBackToV33();
    // As v13 made them: two pages named from labels, and one whose slug
    // already is the key-only one.
    db.prepare('UPDATE public_product_slugs SET slug = ?, display_name = ? WHERE normalized_url = ?')
      .run(OLD_SLUG, 'Made-up Rod (Dad) [truck]', KEY);
    db.prepare('UPDATE public_product_slugs SET slug = ?, display_name = ? WHERE normalized_url = ?')
      .run('reel-my-label-d4e5f6', 'Reel (my label)', reel.normalized_url);
    const netSlug = (db.prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(net.normalized_url) as { slug: string }).slug;

    runMigrations();

    const slugs = db.prepare('SELECT normalized_url, slug, display_name FROM public_product_slugs ORDER BY normalized_url').all() as
      { normalized_url: string; slug: string; display_name: string }[];
    expect(slugs.every(s => /^[0-9a-f]{12}$/.test(s.slug) && s.display_name === '')).toBe(true);
    expect(new Set(slugs.map(s => s.slug)).size).toBe(3);
    expect(slugs.find(s => s.normalized_url === net.normalized_url)!.slug).toBe(netSlug);
    const redirects = db.prepare('SELECT old_slug, slug FROM public_product_slug_redirects ORDER BY old_slug').all() as
      { old_slug: string; slug: string }[];
    const oldSlugs = [OLD_SLUG, 'reel-my-label-d4e5f6'];
    expect(redirects.map(r => r.old_slug).sort()).toEqual(oldSlugs.map(slugRedirectKey).sort());
    const app = makeApp();
    for (const old of oldSlugs) {
      const target = redirects.find(r => r.old_slug === slugRedirectKey(old))!.slug;
      expect((await request(app).get(`/p/${old}`)).headers.location).toBe(`/p/${target}`);
    }
  });

  it('runs on a database whose pages have no titles yet, and running it again changes nothing', () => {
    seedLabelledPage();
    expect(() => runMigrations()).not.toThrow();
    const db = getDb();
    const before = db.prepare('SELECT * FROM public_product_slugs').all();
    const redirects = db.prepare('SELECT * FROM public_product_slug_redirects').all();
    db.prepare('DELETE FROM schema_migrations WHERE version = 34').run();
    runMigrations();
    expect(db.prepare('SELECT * FROM public_product_slugs').all()).toEqual(before);
    expect(db.prepare('SELECT * FROM public_product_slug_redirects').all()).toEqual(redirects);
  });

  it('a rerun never moves a page onto a key-only slug an old link (stored hashed) still redirects from', async () => {
    seedLabelledPage();
    const db = getDb();
    // The key-only slug was already given up once (a rerun after a rollback):
    // an old link redirects from it, stored as its keyed hash, as v35 does.
    db.exec(`CREATE TABLE public_product_slug_redirects (
      old_slug TEXT PRIMARY KEY, slug TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    db.prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 1)')
      .run(slugRedirectKey(untitledSlug(KEY)), 'made-up-elsewhere-abcdef');
    runMigrations();

    const page = db.prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(KEY) as { slug: string };
    expect(page.slug).toBe(untitledSlug(KEY, 4));
    expect(db.prepare('SELECT slug FROM public_product_slug_redirects WHERE old_slug = ?').get(slugRedirectKey(untitledSlug(KEY))))
      .toEqual({ slug: 'made-up-elsewhere-abcdef' });
    expect((await request(makeApp()).get(`/p/${OLD_SLUG}`)).headers.location).toBe(`/p/${page.slug}`);
  });
});
