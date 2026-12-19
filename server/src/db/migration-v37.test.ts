import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { createTracker, addTrackerUrl, deleteTrackerUrl, getStatsForNormalizedUrl } from './queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/**
 * Migration v37: each seller, price row and alert carries the key of the
 * page it was read on (page_key), and public surfaces count only their own
 * page's rows. v37 adds the column and fills it for rows written before;
 * the fill repeats on every start for rows an older build writes.
 * Made-up users, stores and products only.
 */

// A store short link (made-up code) and the made-up product page it resolves to.
const STORE_KEY = 'amazon.com/dp/b0madeup01';
const SHORT_URL = 'https://a.co/d/MadeUpWidget1';
const OTHER_URL = 'https://made-up-seller.example/listing/1';
const OTHER_KEY = 'made-up-seller.example/listing/1';
const GONE_URL = 'https://made-up-gone.example/listing/2';

type Keyed = { id: number; page_key: string | null };
const sellerKeys = (): Keyed[] => getDb().prepare('SELECT id, page_key FROM tracker_urls ORDER BY id').all() as Keyed[];
const priceKeys = (): Array<{ price: number; page_key: string | null }> =>
  getDb().prepare('SELECT price, page_key FROM price_history ORDER BY id').all() as Array<{ price: number; page_key: string | null }>;
const alertKeys = (): Array<{ price: number; page_key: string | null }> =>
  getDb().prepare('SELECT price, page_key FROM notifications ORDER BY id').all() as Array<{ price: number; page_key: string | null }>;

/** Rows as a build before v37 left them: no page_key column at all. */
function dropPageKeyColumns(): void {
  const db = getDb();
  for (const t of ['tracker_urls', 'price_history', 'notifications']) {
    db.exec(`DROP INDEX IF EXISTS idx_${t}_page_key`);
    db.exec(`ALTER TABLE ${t} DROP COLUMN page_key`);
  }
  db.prepare('DELETE FROM schema_migrations WHERE version = 37').run();
}

/**
 * A short-link tracker resolved to the store's page, with a second seller
 * on another site and a deleted seller, each with a price row and an alert.
 */
function seed(): { tracker: number; primary: number; other: number } {
  const db = getDb();
  const userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
  ).run().lastInsertRowid);
  const tracker = createTracker({ name: 'Widget', url: SHORT_URL, user_id: userId }).id;
  const primary = (db.prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(tracker) as { id: number }).id;
  // Its scrapes resolved the short link to the store's page.
  db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(STORE_KEY, tracker);
  db.prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?').run(STORE_KEY, primary);
  const other = addTrackerUrl(tracker, OTHER_URL).id;
  const gone = addTrackerUrl(tracker, GONE_URL).id;
  const price = db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price) VALUES (?, ?, ?)');
  const alert = db.prepare('INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price) VALUES (?, ?, ?, 100)');
  const last = db.prepare('UPDATE tracker_urls SET last_price = ? WHERE id = ?');
  for (const [id, p] of [[primary, 30], [other, 1], [gone, 2]] as const) {
    price.run(tracker, id, p);
    alert.run(tracker, id, p);
    last.run(p, id);
  }
  expect(deleteTrackerUrl(gone, tracker).deleted).toBe(true);
  return { tracker, primary, other };
}

describe('migration v37: prices keyed by the page they were read on', () => {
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

  it("on a pre-v37 database: the primary gets its tracker's resolved key, another site's seller its own, a deleted seller's rows none", () => {
    const { primary, other } = seed();
    dropPageKeyColumns();

    runMigrations();

    expect(sellerKeys()).toEqual([{ id: primary, page_key: STORE_KEY }, { id: other, page_key: OTHER_KEY }]);
    // A deleted seller's rows get '' (counted on no page), so the next start's pass finds nothing.
    expect(priceKeys()).toEqual([{ price: 30, page_key: STORE_KEY }, { price: 1, page_key: OTHER_KEY }, { price: 2, page_key: '' }]);
    expect(alertKeys()).toEqual([{ price: 30, page_key: STORE_KEY }, { price: 1, page_key: OTHER_KEY }, { price: 2, page_key: '' }]);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 30, lowest_ever_price: 30, sample_count: 1 });
    expect(getDb().prepare('SELECT 1 FROM schema_migrations WHERE version = 37').get()).toBeTruthy();
  });

  it("a primary whose own link redirected elsewhere keeps its own key: its old prices don't land on the page it now reaches", () => {
    const db = getDb();
    const userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('sam@example.test', 'h', 'Sam', 'user', 1)`,
    ).run().lastInsertRowid);
    const t = createTracker({ name: 'Widget', url: OTHER_URL, user_id: userId }).id;
    const seller = (db.prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t) as { id: number }).id;
    db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price) VALUES (?, ?, 1)').run(t, seller);
    // Its last scrape before the deploy was redirected to the store's page.
    db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(STORE_KEY, t);
    dropPageKeyColumns();

    runMigrations();

    expect(sellerKeys()).toEqual([{ id: seller, page_key: OTHER_KEY }]);
    expect(priceKeys()).toEqual([{ price: 1, page_key: OTHER_KEY }]);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_ever_price: null, sample_count: 0 });
  });

  it("an amzn.eu primary is a short link too: it gets its tracker's resolved key", () => {
    const db = getDb();
    const userId = Number(db.prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('kim@example.test', 'h', 'Kim', 'user', 1)`,
    ).run().lastInsertRowid);
    const deKey = 'amazon.de/dp/b0madeupde';
    const t = createTracker({ name: 'Widget', url: 'https://amzn.eu/d/MadeUpEuWidget1', user_id: userId }).id;
    const seller = (db.prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t) as { id: number }).id;
    db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price) VALUES (?, ?, 20)').run(t, seller);
    // Its scrapes resolved the short link to the store's page.
    db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(deKey, t);
    dropPageKeyColumns();

    runMigrations();

    expect(sellerKeys()).toEqual([{ id: seller, page_key: deKey }]);
    expect(priceKeys()).toEqual([{ price: 20, page_key: deKey }]);
  });

  it('running it again changes nothing', () => {
    seed();
    dropPageKeyColumns();
    runMigrations();
    const once = { sellers: sellerKeys(), prices: priceKeys(), alerts: alertKeys() };
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 37').run();

    runMigrations();

    expect({ sellers: sellerKeys(), prices: priceKeys(), alerts: alertKeys() }).toEqual(once);
  });

  it('keeps a key already set, even where the fill would pick another', () => {
    const { primary } = seed();
    const db = getDb();
    db.prepare("UPDATE tracker_urls SET page_key = 'made-up-elsewhere.example/p' WHERE id = ?").run(primary);
    db.prepare("UPDATE price_history SET page_key = 'made-up-elsewhere.example/p' WHERE tracker_url_id = ?").run(primary);
    db.prepare('DELETE FROM schema_migrations WHERE version = 37').run();

    runMigrations();

    expect(sellerKeys()[0]).toEqual({ id: primary, page_key: 'made-up-elsewhere.example/p' });
    expect(priceKeys()[0]).toEqual({ price: 30, page_key: 'made-up-elsewhere.example/p' });
  });

  it('rows an older build writes after v37 ran get keys on the next start, with row 37 still recorded', () => {
    const { tracker, primary, other } = seed();
    runMigrations();
    const db = getDb();
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 37').get()).toBeTruthy();
    // The older build: a new seller and new rows, none with a key.
    const later = addTrackerUrl(tracker, 'https://made-up-later.example/listing/3').id;
    db.prepare('UPDATE tracker_urls SET page_key = NULL WHERE id = ?').run(later);
    db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price) VALUES (?, ?, 29), (?, ?, 0.5), (?, ?, 0.4)')
      .run(tracker, primary, tracker, other, tracker, later);
    db.prepare('INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price) VALUES (?, ?, 0.5, 100)').run(tracker, other);

    runMigrations();

    expect(sellerKeys().find(s => s.id === later)!.page_key).toBe('made-up-later.example/listing/3');
    expect(priceKeys().slice(-3)).toEqual([
      { price: 29, page_key: STORE_KEY },
      { price: 0.5, page_key: OTHER_KEY },
      { price: 0.4, page_key: 'made-up-later.example/listing/3' },
    ]);
    expect(alertKeys().slice(-1)).toEqual([{ price: 0.5, page_key: OTHER_KEY }]);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_ever_price: 29, sample_count: 2 });
  });
});
