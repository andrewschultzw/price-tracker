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
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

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
    expect(db.prepare('SELECT slug FROM public_product_slug_redirects WHERE old_slug = ?').get(OLD_SLUG)).toEqual({ slug: page.slug });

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
});
