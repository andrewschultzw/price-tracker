import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { createTracker, getSlugRedirect } from './queries.js';
import { publicPageRedirect } from '../routes/public-products.js';
import {
  initSettingsCrypto,
  _resetForTests as resetCrypto,
  slugRedirectKey,
  SLUG_REDIRECT_KEY_PREFIX,
} from '../crypto/settings-crypto.js';

/**
 * Migration v35: v34 kept every old, label-bearing public slug in plain text
 * as a redirect. v35 stores each as a keyed hash; old links still redirect.
 * Made-up users, stores and labels only.
 */

const KEY = 'shop.example/products/made-up-rod';
const LABEL_SLUG = 'made-up-rod-for-dad-a1b2c3';
const OTHER_LABEL_SLUG = 'reel-my-label-d4e5f6';

function makeApp(): express.Express {
  const app = express();
  app.get('/p/:slug', publicPageRedirect);
  return app;
}

/** The table as v34 left it on a live database: plain old slugs. */
function seedPlainRedirects(): string {
  const db = getDb();
  const userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
  ).run().lastInsertRowid);
  createTracker({ name: 'Made-up Rod (Dad)', url: `https://${KEY}`, user_id: userId });
  const live = (db.prepare('SELECT slug FROM public_product_slugs WHERE normalized_url = ?').get(KEY) as { slug: string }).slug;
  const add = db.prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, ?)');
  add.run(LABEL_SLUG, live, 1);
  add.run(OTHER_LABEL_SLUG, live, 2);
  db.prepare('DELETE FROM schema_migrations WHERE version = 35').run();
  return live;
}

const rows = () =>
  getDb().prepare('SELECT old_slug, slug, created_at FROM public_product_slug_redirects ORDER BY old_slug').all() as
    { old_slug: string; slug: string; created_at: number }[];

describe('migration v35: old public slugs stored as keyed hashes', () => {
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

  it('replaces each plain old slug with its keyed hash, and the old links still redirect', async () => {
    const live = seedPlainRedirects();
    runMigrations();

    expect(rows()).toEqual([
      { old_slug: slugRedirectKey(LABEL_SLUG), slug: live, created_at: 1 },
      { old_slug: slugRedirectKey(OTHER_LABEL_SLUG), slug: live, created_at: 2 },
    ].sort((a, b) => a.old_slug.localeCompare(b.old_slug)));
    const app = makeApp();
    for (const old of [LABEL_SLUG, OTHER_LABEL_SLUG]) {
      const res = await request(app).get(`/p/${old}`);
      expect(res.status).toBe(301);
      expect(res.headers.location).toBe(`/p/${live}`);
    }
  });

  it('leaves no label words anywhere in the table', () => {
    seedPlainRedirects();
    runMigrations();
    const dump = JSON.stringify(getDb().prepare('SELECT * FROM public_product_slug_redirects').all());
    // Whole slugs and words that aren't hex ("dad" alone is valid hex).
    for (const text of [LABEL_SLUG, OTHER_LABEL_SLUG, 'for-dad', 'my-label', 'reel']) expect(dump).not.toContain(text);
    expect(rows().every(r => r.old_slug.startsWith(SLUG_REDIRECT_KEY_PREFIX))).toBe(true);
  });

  it('is keyed: the same slug under another settings key is stored differently', () => {
    const first = slugRedirectKey(LABEL_SLUG);
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    expect(slugRedirectKey(LABEL_SLUG)).not.toBe(first);
    expect(slugRedirectKey(LABEL_SLUG)).toMatch(/^h1:[0-9a-f]{64}$/);
  });

  it('running it again changes nothing, and an already-hashed row is left as it is', () => {
    seedPlainRedirects();
    runMigrations();
    const once = rows();
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 35').run();
    runMigrations();
    expect(rows()).toEqual(once);
  });

  it('after a rollback, a plain row an older build wrote wins over the hashed row for the same slug', () => {
    // v35 ran, then an older build (which can't see hashed rows) reused the
    // slug and wrote a newer plain redirect. Re-deploying reruns v35.
    const live = seedPlainRedirects();
    runMigrations();
    getDb().prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 9)')
      .run(LABEL_SLUG, 'made-up-newer-target-abcdef');
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 35').run();
    runMigrations();
    expect(getSlugRedirect(LABEL_SLUG)).toBe('made-up-newer-target-abcdef');
    expect(getSlugRedirect(OTHER_LABEL_SLUG)).toBe(live);
    expect(rows().every(r => r.old_slug.startsWith(SLUG_REDIRECT_KEY_PREFIX))).toBe(true);
  });

  it('a plain row left by an older build is hashed on the next start even when row 35 was not deleted', async () => {
    // The rollback note says to delete schema_migrations row 35 before
    // re-deploying; if that's forgotten, v35 doesn't rerun, but its pass
    // runs on every start, so the old link still redirects.
    const live = seedPlainRedirects();
    runMigrations();
    getDb().prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 9)')
      .run('made-up-reel-for-mom-0a1b2c', live);
    expect(getDb().prepare('SELECT 1 FROM schema_migrations WHERE version = 35').get()).toBeTruthy();
    runMigrations();
    expect(rows().every(r => r.old_slug.startsWith(SLUG_REDIRECT_KEY_PREFIX))).toBe(true);
    const res = await request(makeApp()).get('/p/made-up-reel-for-mom-0a1b2c');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe(`/p/${live}`);
  });

  it('a live page still wins over an old link that shares its slug', () => {
    const live = seedPlainRedirects();
    getDb().prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 3)')
      .run(live, 'made-up-elsewhere-abcdef');
    runMigrations();
    expect(getSlugRedirect(live)).toBeNull();
    expect(getSlugRedirect(LABEL_SLUG)).toBe(live);
  });

  it('fails loudly, changing nothing, without the settings key', () => {
    seedPlainRedirects();
    const before = rows();
    resetCrypto();
    expect(() => runMigrations()).toThrow(/not initialized/);
    expect(rows()).toEqual(before);
  });
});
