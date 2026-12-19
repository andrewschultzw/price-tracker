import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import {
  createTracker,
  createSlugForUrl,
  deleteTracker,
  getProductBySlug,
  getSlugForTracker,
  getSlugRedirect,
  listAllSlugs,
  updateTracker,
  updateTrackerNormalizedUrl,
} from './queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/**
 * Migration v24 — key Amazon on ASIN.
 *   - Amazon seller URLs and trackers.url become https://www.amazon.com/dp/<ASIN>
 *   - sellers on one tracker that collapse to the same URL and condition
 *     merge into the lowest-position one, keeping all price history
 *   - trackers.normalized_url and public page keys re-key to amazon.com/dp/<asin>
 *   - public pages bind to a tracker (tracker_id) and follow it
 *
 * All ASINs and ids here are made up.
 */

const ASIN = 'B0FAKE1234';
const CANON = `https://www.amazon.com/dp/${ASIN}`;
const KEY = `amazon.com/dp/${ASIN.toLowerCase()}`;
const SHARE_A = `https://www.amazon.com/Fake-Widget-Thing/dp/${ASIN}/ref=sr_1_1?crid=FAKECRID&th=1&psc=1`;
const SHARE_B = `https://amazon.com/gp/product/${ASIN}?colid=FAKELIST1&coliid=FAKEITEM1&linkId=fakelinkid&tag=fake-20`;
const OLD_KEY = `amazon.com/fake-widget-thing/dp/${ASIN.toLowerCase()}`;

/** Forget v24 ran, so runMigrations() runs it again on seeded rows. */
function rewindToV23(): void {
  getDb().prepare('DELETE FROM schema_migrations WHERE version >= 24').run();
}

function seedUser(): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES ('m@example.com', 'h', 'M', 'user', 1)`,
  ).run().lastInsertRowid);
}

function seedTracker(userId: number, url: string, normalizedUrl: string | null): number {
  return Number(getDb().prepare(
    `INSERT INTO trackers (name, url, normalized_url, user_id) VALUES ('Widget', ?, ?, ?)`,
  ).run(url, normalizedUrl, userId).lastInsertRowid);
}

function seedSeller(trackerId: number, url: string, position: number, condition = 'new'): number {
  return Number(getDb().prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position, condition) VALUES (?, ?, ?, ?)`,
  ).run(trackerId, url, position, condition).lastInsertRowid);
}

function seedPrice(trackerId: number, sellerId: number, price: number): void {
  getDb().prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price) VALUES (?, ?, ?)')
    .run(trackerId, sellerId, price);
}

function seedSlug(slug: string, key: string, createdAt: number): void {
  getDb().prepare(
    `INSERT INTO public_product_slugs (slug, normalized_url, display_name, created_at) VALUES (?, ?, 'Widget', ?)`,
  ).run(slug, key, createdAt);
}

// Migration v34 (run after v24 here) moves every seeded page to a key-only
// slug and redirects the old one: follow it.
const bySlug = (slug: string) => getProductBySlug(getSlugRedirect(slug) ?? slug);
// The sitemap lists only pages with a scraped title.
const giveTitle = (slug: string) =>
  getDb().prepare(`UPDATE public_product_slugs SET product_title = 'Made-up Widget' WHERE slug = ?`).run(slug);

const sellers = (trackerId: number) => getDb().prepare(
  'SELECT id, url, position, condition FROM tracker_urls WHERE tracker_id = ? ORDER BY position, id',
).all(trackerId) as Array<{ id: number; url: string; position: number; condition: string }>;

const tracker = (id: number) => getDb().prepare('SELECT url, normalized_url FROM trackers WHERE id = ?')
  .get(id) as { url: string; normalized_url: string | null };

describe('migration v24 — Amazon keyed on ASIN', () => {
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

  it('adds public_product_slugs.tracker_id', () => {
    const cols = (getDb().pragma('table_info(public_product_slugs)') as { name: string }[]).map(c => c.name);
    expect(cols).toContain('tracker_id');
  });

  it('rewrites Amazon seller URLs and trackers.url to /dp/<ASIN>, and re-keys the tracker', () => {
    rewindToV23();
    const t = seedTracker(seedUser(), SHARE_A, OLD_KEY);
    const s = seedSeller(t, SHARE_A, 0);

    runMigrations();

    expect(sellers(t)).toEqual([expect.objectContaining({ id: s, url: CANON })]);
    expect(tracker(t)).toEqual({ url: CANON, normalized_url: KEY });
  });

  it('leaves non-Amazon sellers and short links alone', () => {
    rewindToV23();
    const t = seedTracker(seedUser(), 'https://amzn.to/fakeShort', KEY);
    seedSeller(t, 'https://amzn.to/fakeShort', 0);
    seedSeller(t, 'https://shop.example.com/widget?utm_source=x', 1);

    runMigrations();

    expect(sellers(t).map(x => x.url)).toEqual(['https://amzn.to/fakeShort', 'https://shop.example.com/widget?utm_source=x']);
    expect(tracker(t)).toEqual({ url: 'https://amzn.to/fakeShort', normalized_url: KEY });
  });

  it('does not re-key non-Amazon trackers or pages whose params look like Amazon share params', () => {
    rewindToV23();
    const key = 'shop.example.com/p?colid=red&creative=x&id=5';
    const t = seedTracker(seedUser(), 'https://shop.example.com/p?id=5&colid=red&creative=x', key);
    seedSlug('red-widget', key, 1);

    runMigrations();

    expect(tracker(t).normalized_url).toBe(key);
    expect(bySlug('red-widget')!.normalized_url).toBe(key);
  });

  it('merges two sellers that collapse to one URL into the lower position, keeping all price history', () => {
    rewindToV23();
    const t = seedTracker(seedUser(), SHARE_A, OLD_KEY);
    const primary = seedSeller(t, SHARE_A, 0);
    const other = seedSeller(t, 'https://shop.example.com/widget', 1);
    const dup = seedSeller(t, SHARE_B, 2);
    seedPrice(t, primary, 20);
    seedPrice(t, dup, 18);
    seedPrice(t, dup, 19);

    runMigrations();

    expect(sellers(t).map(x => x.id)).toEqual([primary, other]);
    const history = getDb().prepare(
      'SELECT tracker_url_id, price FROM price_history WHERE tracker_id = ? ORDER BY price',
    ).all(t) as Array<{ tracker_url_id: number; price: number }>;
    expect(history).toEqual([
      { tracker_url_id: primary, price: 18 },
      { tracker_url_id: primary, price: 19 },
      { tracker_url_id: primary, price: 20 },
    ]);
  });

  it('never merges sellers with different conditions', () => {
    rewindToV23();
    const t = seedTracker(seedUser(), SHARE_A, OLD_KEY);
    const fresh = seedSeller(t, SHARE_A, 0, 'new');
    const warehouse = seedSeller(t, SHARE_B, 1, 'warehouse');

    runMigrations();

    expect(sellers(t)).toEqual([
      expect.objectContaining({ id: fresh, url: CANON, condition: 'new' }),
      expect.objectContaining({ id: warehouse, url: CANON, condition: 'warehouse' }),
    ]);
  });

  it('does not merge the same product across different trackers', () => {
    rewindToV23();
    const userId = seedUser();
    const t1 = seedTracker(userId, SHARE_A, OLD_KEY);
    const t2 = seedTracker(userId, SHARE_B, OLD_KEY);
    seedSeller(t1, SHARE_A, 0);
    seedSeller(t2, SHARE_B, 0);

    runMigrations();

    expect(sellers(t1)).toHaveLength(1);
    expect(sellers(t2)).toHaveLength(1);
  });

  it('binds pages to their tracker and re-keys them; the older page wins a shared key', () => {
    rewindToV23();
    const userId = seedUser();
    const t = seedTracker(userId, SHARE_A, OLD_KEY);
    seedSlug('widget-old', OLD_KEY, 1);
    // A second page whose key also collapses to KEY, and whose tracker is gone.
    seedSlug('widget-gp', `amazon.com/gp/product/${ASIN.toLowerCase()}`, 2);

    runMigrations();

    const page = bySlug('widget-old')!;
    expect(page.tracker_id).toBe(t);
    expect(page.normalized_url).toBe(KEY);
    expect(page.key).toBe(KEY);
    // The younger page keeps its old stored key (the key is UNIQUE). v24
    // bound it to the tracker now holding the new key; the start-up pass
    // (v36's, item C) then lets go of it, as a re-key onto a key another
    // page owns does, so it is never merged into the other page.
    const younger = bySlug('widget-gp')!;
    expect(younger.normalized_url).toBe(`amazon.com/gp/product/${ASIN.toLowerCase()}`);
    expect(younger.tracker_id).toBeNull();
    expect(younger.key).toBe(`amazon.com/gp/product/${ASIN.toLowerCase()}`);
    expect(getSlugForTracker(t, KEY)).toBe(page.slug);
  });

  it('is safe to run twice', () => {
    rewindToV23();
    const t = seedTracker(seedUser(), SHARE_A, OLD_KEY);
    seedSeller(t, SHARE_A, 0);
    seedSeller(t, SHARE_B, 1);
    runMigrations();
    const after1 = sellers(t);
    rewindToV23();
    runMigrations();
    expect(sellers(t)).toEqual(after1);
  });
});

describe('public pages bound to trackers', () => {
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

  it('createTracker stores the canonical Amazon URL and binds the new page', () => {
    const tr = createTracker({ name: 'Widget', url: SHARE_B, user_id: seedUser() });
    expect(tr.url).toBe(CANON);
    expect(tr.normalized_url).toBe(KEY);
    const slug = getSlugForTracker(tr.id, tr.normalized_url)!;
    const page = getProductBySlug(slug)!;
    expect(page.tracker_id).toBe(tr.id);
    expect(JSON.stringify(page)).not.toMatch(/colid|coliid|linkid|tag=/i);
  });

  it('updateTracker stores an edited Amazon URL in canonical form', () => {
    const userId = seedUser();
    const tr = createTracker({ name: 'Widget', url: 'https://shop.example.com/w', user_id: userId });
    expect(updateTracker(tr.id, { url: SHARE_B }, userId)!.url).toBe(CANON);
    expect(updateTracker(tr.id, { url: 'https://shop.example.com/w?color=red' }, userId)!.url)
      .toBe('https://shop.example.com/w?color=red');
  });

  it('an untitled page follows its tracker re-keyed after a redirect', () => {
    const tr = createTracker({ name: 'Widget', url: 'https://shop.example.com/old-path', user_id: seedUser() });
    const slug = getSlugForTracker(tr.id, tr.normalized_url)!;

    updateTrackerNormalizedUrl(tr.id, 'shop.example.com/new-path');

    const page = getProductBySlug(slug)!;
    expect(page.key).toBe('shop.example.com/new-path');
    expect(page.normalized_url).toBe('shop.example.com/new-path');
  });

  it('a titled page stays on its key when its tracker is re-keyed after a redirect; the tracker gets a page for the new key', () => {
    const tr = createTracker({ name: 'Widget', url: 'https://shop.example.com/old-path', user_id: seedUser() });
    const slug = getSlugForTracker(tr.id, tr.normalized_url)!;
    giveTitle(slug);

    updateTrackerNormalizedUrl(tr.id, 'shop.example.com/new-path');

    const page = getProductBySlug(slug)!;
    expect(page.key).toBe('shop.example.com/old-path');
    expect(page.tracker_id).toBeNull();
    const fresh = getSlugForTracker(tr.id, 'shop.example.com/new-path')!;
    expect(fresh).not.toBe(slug);
    expect(getProductBySlug(fresh)!.key).toBe('shop.example.com/new-path');
  });

  it('when another page already owns the new key, the tracker lets go of its untitled page and uses that one', () => {
    const tr = createTracker({ name: 'Widget', url: 'https://shop.example.com/old-path', user_id: seedUser() });
    const slug = getSlugForTracker(tr.id, tr.normalized_url)!;
    const other = createSlugForUrl('shop.example.com/new-path')!;

    updateTrackerNormalizedUrl(tr.id, 'shop.example.com/new-path');

    const page = getProductBySlug(slug)!;
    expect(page.normalized_url).toBe('shop.example.com/old-path');
    expect(page.key).toBe('shop.example.com/old-path');
    expect(page.tracker_id).toBeNull();
    expect(getSlugForTracker(tr.id, 'shop.example.com/new-path')).toBe(other.slug);
  });

  it('drops a page from the sitemap once nothing tracks its product', () => {
    const userId = seedUser();
    const tr = createTracker({ name: 'Widget', url: 'https://shop.example.com/gone', user_id: userId });
    const slug = getSlugForTracker(tr.id, tr.normalized_url)!;
    giveTitle(slug);
    expect(listAllSlugs().map(r => r.slug)).toContain(slug);

    deleteTracker(tr.id, userId);

    expect(listAllSlugs().map(r => r.slug)).not.toContain(slug);
    // The page itself still resolves (old links don't 404 on the row).
    expect(getProductBySlug(slug)).not.toBeNull();
  });
});
