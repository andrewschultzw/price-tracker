import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { createTracker, addTrackerUrl, deleteTrackerUrl, getStatsForNormalizedUrl } from './queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/**
 * Migration v38: public prices count only reads by a strategy on the
 * public list (lib/public-sources.ts). Sellers' current prices and alerts
 * get the strategy that read them, from their price rows; rows from before
 * v23 (no source) of trackers with a CSS selector are taken as the
 * selector's. Made-up users, stores and products only.
 */

const STORE_URL = 'https://shop.example/products/made-up-widget';
const STORE_KEY = 'shop.example/products/made-up-widget';

type Row = { price: number; source: string | null };
const priceSources = (): Row[] => getDb().prepare('SELECT price, source FROM price_history ORDER BY id').all() as Row[];
const alertSources = (): Row[] => getDb().prepare('SELECT price, source FROM notifications ORDER BY id').all() as Row[];
const sellerSources = (): Array<{ id: number; last_source: string | null }> =>
  getDb().prepare('SELECT id, last_source FROM tracker_urls ORDER BY id').all() as Array<{ id: number; last_source: string | null }>;

/** As a build before v38 left them: no last_source or alert source. */
function dropSourceColumns(): void {
  const db = getDb();
  db.exec('ALTER TABLE tracker_urls DROP COLUMN last_source');
  db.exec('ALTER TABLE notifications DROP COLUMN source');
  db.prepare('DELETE FROM schema_migrations WHERE version = 38').run();
}

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

const primaryOf = (trackerId: number): number =>
  (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(trackerId) as { id: number }).id;

/** A price row and an alert read on the store page, with the seller's current price, as an older build wrote them. */
function priceAndAlert(trackerId: number, sellerId: number, price: number, source: string | null, at: string): void {
  const db = getDb();
  db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, source, page_key, scraped_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(trackerId, sellerId, price, source, STORE_KEY, at);
  db.prepare(
    'INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, page_key, sent_at) VALUES (?, ?, ?, 100, ?, ?)',
  ).run(trackerId, sellerId, price, STORE_KEY, at);
  db.prepare('UPDATE tracker_urls SET last_price = ? WHERE id = ?').run(price, sellerId);
}

describe('migration v38: public prices only from structured reads', () => {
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

  it("records each seller's and alert's strategy from its price rows; only structured reads stay public", () => {
    const user = seedUser('pat@example.test');
    const plain = createTracker({ name: 'Widget', url: STORE_URL, user_id: user }).id;
    const selector = createTracker({ name: 'Widget', url: `${STORE_URL}?ref=made-up`, css_selector: '.price', user_id: user }).id;
    const ai = createTracker({ name: 'Widget', url: `${STORE_URL}?utm_source=made-up`, user_id: user }).id;
    // The plain tracker: an old row with no source, then a JSON-LD read.
    priceAndAlert(plain, primaryOf(plain), 30, null, '2026-11-01 10:00:00');
    priceAndAlert(plain, primaryOf(plain), 29, 'json-ld', '2026-12-10 10:00:00');
    // The selector tracker: an old row (no source), then a selector read.
    priceAndAlert(selector, primaryOf(selector), 5, null, '2026-11-01 10:00:00');
    priceAndAlert(selector, primaryOf(selector), 4, 'css-selector', '2026-12-10 10:00:00');
    // The AI-read tracker.
    priceAndAlert(ai, primaryOf(ai), 3, 'ai_fallback', '2026-12-10 10:00:00');
    // A tracker whose selector is only blank space has no selector: its old row stays public.
    const blank = createTracker({ name: 'Widget', url: `${STORE_URL}?ref=blank`, user_id: user }).id;
    getDb().prepare("UPDATE trackers SET css_selector = '  ' WHERE id = ?").run(blank);
    getDb().prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, source, page_key, scraped_at) VALUES (?, ?, 31, NULL, ?, ?)')
      .run(blank, primaryOf(blank), STORE_KEY, '2026-11-01 10:00:00');
    dropSourceColumns();

    runMigrations();

    expect(priceSources()).toEqual([
      { price: 30, source: null }, { price: 29, source: 'json-ld' },
      { price: 5, source: 'css-selector' }, { price: 4, source: 'css-selector' },
      { price: 3, source: 'ai_fallback' }, { price: 31, source: null },
    ]);
    expect(alertSources()).toEqual([
      { price: 30, source: null }, { price: 29, source: 'json-ld' },
      { price: 5, source: 'css-selector' }, { price: 4, source: 'css-selector' },
      { price: 3, source: 'ai_fallback' },
    ]);
    expect(sellerSources().map(s => s.last_source)).toEqual(['json-ld', 'css-selector', 'ai_fallback', null]);
    // Only the plain tracker's rows count (the old one with no source, and
    // the JSON-LD read) and the blank-selector tracker's old row.
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 29, lowest_ever_price: 29, sample_count: 3 });
  });

  it("a seller with no price yet keeps no source, and an alert whose seller was deleted gets none", () => {
    const user = seedUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, user_id: user }).id;
    const second = addTrackerUrl(t, 'https://made-up-seller.example/listing/1').id;
    priceAndAlert(t, second, 7, 'json-ld', '2026-12-10 10:00:00');
    expect(deleteTrackerUrl(second, t).deleted).toBe(true);
    dropSourceColumns();

    runMigrations();

    expect(sellerSources()).toEqual([{ id: primaryOf(t), last_source: null }]);
    expect(alertSources()).toEqual([{ price: 7, source: null }]);
  });

  it("a seller with price rows but no current price keeps no source", () => {
    const user = seedUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, user_id: user }).id;
    priceAndAlert(t, primaryOf(t), 7, 'json-ld', '2026-12-10 10:00:00');
    getDb().prepare('UPDATE tracker_urls SET last_price = NULL').run();
    dropSourceColumns();

    runMigrations();

    expect(sellerSources()).toEqual([{ id: primaryOf(t), last_source: null }]);
  });

  it("a selector tracker's seller and alert with no price row to go by are taken as the selector's", () => {
    const user = seedUser('pat@example.test');
    const selector = createTracker({ name: 'Widget', url: STORE_URL, css_selector: '.price', user_id: user }).id;
    const plain = createTracker({ name: 'Widget', url: `${STORE_URL}?ref=made-up`, user_id: user }).id;
    const db = getDb();
    for (const t of [selector, plain]) {
      // A current price copied from before sellers had rows, and an alert older than any row.
      db.prepare('UPDATE tracker_urls SET last_price = 9, page_key = ? WHERE id = ?').run(STORE_KEY, primaryOf(t));
      db.prepare(
        "INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, page_key, sent_at) VALUES (?, ?, 9, 100, ?, '2026-10-01 10:00:00')",
      ).run(t, primaryOf(t), STORE_KEY);
    }
    dropSourceColumns();

    runMigrations();

    expect(sellerSources().map(s => s.last_source)).toEqual(['css-selector', null]);
    expect(alertSources().map(a => a.source)).toEqual(['css-selector', null]);
    // Only the plain tracker's seller counts.
    expect(getStatsForNormalizedUrl(STORE_KEY).lowest_current_price).toBe(9);
    db.prepare('UPDATE tracker_urls SET last_price = 10 WHERE id = ?').run(primaryOf(plain));
    expect(getStatsForNormalizedUrl(STORE_KEY).lowest_current_price).toBe(10);
  });

  it('running it again changes nothing', () => {
    const user = seedUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, css_selector: '.price', user_id: user }).id;
    priceAndAlert(t, primaryOf(t), 5, null, '2026-11-01 10:00:00');
    dropSourceColumns();
    runMigrations();
    const once = { prices: priceSources(), alerts: alertSources(), sellers: sellerSources() };
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 38').run();

    runMigrations();

    expect({ prices: priceSources(), alerts: alertSources(), sellers: sellerSources() }).toEqual(once);
  });

  it("the page key pass keys what it can't key '' (a deleted seller's rows, a seller URL that doesn't parse), so next time it has nothing to do", () => {
    const user = seedUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, user_id: user }).id;
    const second = addTrackerUrl(t, 'https://made-up-seller.example/listing/1').id;
    const third = addTrackerUrl(t, 'https://made-up-seller.example/listing/2').id;
    priceAndAlert(t, second, 7, 'json-ld', '2026-12-10 10:00:00');
    expect(deleteTrackerUrl(second, t).deleted).toBe(true);
    // As v37's fill left it on a live database: the deleted seller's rows
    // unkeyed, and a seller whose stored URL can't be keyed.
    getDb().prepare('UPDATE price_history SET page_key = NULL').run();
    getDb().prepare('UPDATE notifications SET page_key = NULL').run();
    getDb().prepare("UPDATE tracker_urls SET url = 'not a url', page_key = NULL WHERE id = ?").run(third);
    dropSourceColumns();
    runMigrations();
    expect(getDb().prepare('SELECT page_key FROM price_history').all()).toEqual([{ page_key: '' }]);
    expect(getDb().prepare('SELECT page_key FROM notifications').all()).toEqual([{ page_key: '' }]);
    expect(getDb().prepare('SELECT page_key FROM tracker_urls WHERE id = ?').get(third)).toEqual({ page_key: '' });
    // Nothing is left for the every-start pass to read (it reads only NULL keys).
    const unkeyed = (table: string): number =>
      (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE page_key IS NULL`).get() as { n: number }).n;
    expect([unkeyed('tracker_urls'), unkeyed('price_history'), unkeyed('notifications')]).toEqual([0, 0, 0]);
  });

  it('on every start, heals what a build without v38 wrote after a rollback', () => {
    const user = seedUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, user_id: user }).id;
    const seller = primaryOf(t);
    const db = getDb();
    const now = (db.prepare("SELECT datetime('now') AS n").get() as { n: string }).n;
    // This build: a JSON-LD read at 20, with its source on the seller.
    db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, source, page_key, scraped_at) VALUES (?, ?, 20, ?, ?, ?)')
      .run(t, seller, 'json-ld', STORE_KEY, '2026-12-01 10:00:00');
    db.prepare("UPDATE tracker_urls SET last_price = 20, last_source = 'json-ld' WHERE id = ?").run(seller);
    // The older build: a selector read at 2 (row with its source, seller's last_source untouched), its
    // alert with no source, and an alert from two weeks ago with none (Deals no longer shows it).
    db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, source, page_key, scraped_at) VALUES (?, ?, 2, ?, ?, ?)')
      .run(t, seller, 'css-selector', STORE_KEY, now);
    db.prepare('UPDATE tracker_urls SET last_price = 2 WHERE id = ?').run(seller);
    const alert = db.prepare(
      'INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, page_key, sent_at) VALUES (?, ?, 2, 100, ?, ?)',
    );
    alert.run(t, seller, STORE_KEY, now);
    alert.run(t, seller, STORE_KEY, '2026-12-01 10:00:00');
    expect(getStatsForNormalizedUrl(STORE_KEY).lowest_current_price).toBe(2);

    runMigrations(); // v38 is recorded already: only the every-start pass runs.

    expect(sellerSources()).toEqual([{ id: seller, last_source: 'css-selector' }]);
    expect(db.prepare('SELECT sent_at, source FROM notifications ORDER BY id').all())
      .toEqual([{ sent_at: now, source: 'css-selector' }, { sent_at: '2026-12-01 10:00:00', source: null }]);
    expect(getStatsForNormalizedUrl(STORE_KEY).lowest_current_price).toBeNull();
  });

  it("doesn't pair a seller's older price with a newer row's source (a crash between the row and the seller)", () => {
    const user = seedUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, user_id: user }).id;
    const seller = primaryOf(t);
    const db = getDb();
    const row = db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, source, page_key, scraped_at) VALUES (?, ?, ?, ?, ?, ?)');
    // A selector read at 2, fully written.
    row.run(t, seller, 2, 'css-selector', STORE_KEY, '2026-12-01 10:00:00');
    db.prepare("UPDATE tracker_urls SET last_price = 2, last_source = 'css-selector', page_key = ? WHERE id = ?").run(STORE_KEY, seller);
    // A JSON-LD read at 20: its row is written, then the process dies before the seller is updated.
    row.run(t, seller, 20, 'json-ld', STORE_KEY, '2026-12-02 10:00:00');

    runMigrations();

    expect(sellerSources()).toEqual([{ id: seller, last_source: 'css-selector' }]);
    expect(getStatsForNormalizedUrl(STORE_KEY).lowest_current_price).toBeNull();
  });

  it('takes the latest row by id when two share a second', () => {
    const user = seedUser('pat@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, user_id: user }).id;
    const seller = primaryOf(t);
    const db = getDb();
    const row = db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, source, page_key, scraped_at) VALUES (?, ?, 5, ?, ?, ?)');
    row.run(t, seller, 'json-ld', STORE_KEY, '2026-12-01 10:00:00');
    row.run(t, seller, 'css-selector', STORE_KEY, '2026-12-01 10:00:00');
    // The older build updated the price but not the source.
    db.prepare("UPDATE tracker_urls SET last_price = 5, last_source = 'json-ld', page_key = ? WHERE id = ?").run(STORE_KEY, seller);

    runMigrations();

    expect(sellerSources()).toEqual([{ id: seller, last_source: 'css-selector' }]);
  });

  it("gives a database schema.ts made fresh the seller indexes v4 makes only on old ones, and the heal looks rows up by them", () => {
    const indexes = (): string[] => (getDb().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_price_history_tracker_url_id', 'idx_notifications_tracker_url_id') ORDER BY name",
    ).all() as { name: string }[]).map(r => r.name);
    // initializeSchema ran this build's start already; as a fresh database
    // under an older build was, with all migrations recorded:
    getDb().exec('DROP INDEX idx_price_history_tracker_url_id; DROP INDEX idx_notifications_tracker_url_id');
    expect(indexes()).toEqual([]);

    runMigrations();

    expect(indexes()).toEqual(['idx_notifications_tracker_url_id', 'idx_price_history_tracker_url_id']);
    // The heal's per-seller lookups (its latest-row and alert subqueries).
    const plan = (sql: string): string =>
      (getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail).join('\n');
    const latest = plan('SELECT (SELECT ph.source FROM price_history ph WHERE ph.tracker_url_id = tracker_urls.id ORDER BY ph.id DESC LIMIT 1) FROM tracker_urls');
    const atAlert = plan(`SELECT (SELECT ph.source FROM price_history ph
      WHERE ph.tracker_url_id = notifications.tracker_url_id AND ph.scraped_at <= notifications.sent_at ORDER BY ph.id DESC LIMIT 1) FROM notifications`);
    for (const p of [latest, atAlert]) {
      expect(p).toContain('USING INDEX idx_price_history_tracker_url_id');
      expect(p).not.toMatch(/SCAN ph\b/);
    }
  });
});
