import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  addPriceRecord, addTrackerUrl, createTracker, getTrackerUrlsForTracker, linkPast, rejoinPast, replaceTrackerUrl,
} from './queries.js';

// Made-up data only.
const columns = () => (getDb().pragma('table_info(price_history)') as { name: string }[]).map(c => c.name);
const readings = () => getDb().prepare('SELECT id, tracker_id, tracker_url_id, price, page_key, condition, scraped_at FROM price_history ORDER BY id').all();
const count = (sql: string) => getDb().prepare(`SELECT COUNT(*) FROM ${sql}`).pluck().get();

let trackerId: number;

/** Change the first store's link, as db/link-change.ts does. */
function change(url: string) {
  const [old] = getTrackerUrlsForTracker(trackerId);
  const keys = [new URL(url).host + new URL(url).pathname];
  const past = linkPast(old, keys, 'new');
  const store = replaceTrackerUrl(old, url, 'new', past);
  rejoinPast(store, keys, past);
  addPriceRecord(trackerId, 90, 'USD', store.id, 'json-ld');
  return store.id;
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')`).run();
  trackerId = createTracker({ name: 'Lamp', url: 'https://shop.example/lamp', user_id: 1 }).id;
  addTrackerUrl(trackerId, 'https://third.example/lamp', 'new');
  for (const s of getTrackerUrlsForTracker(trackerId)) for (const p of [100, 99]) addPriceRecord(trackerId, p, 'USD', s.id, 'json-ld');
  // As a build with v48 leaves it. Made again without the column: SQLite
  // can't drop a last column with a comment above it.
  const made = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'price_history'`).pluck().get() as string;
  const v48 = made.replace(/condition TEXT,[^]*$/, 'condition TEXT)');
  const indexes = db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name = 'price_history' AND type = 'index' AND sql NOT LIKE '%replaced_link%'`).pluck().all() as string[];
  const kept = columns().filter(c => c !== 'replaced_link').join(', ');
  db.pragma('foreign_keys = OFF');
  db.exec(`ALTER TABLE price_history RENAME TO newer; ${v48}; INSERT INTO price_history (${kept}) SELECT ${kept} FROM newer; DROP TABLE newer;
    DROP TABLE replaced_links; ${indexes.join(';')}; DELETE FROM schema_migrations WHERE version = 49`);
  db.pragma('foreign_keys = ON');
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('migration v49: links that were changed', () => {
  it('adds an empty table and an empty column to a v48 database and changes no reading; starting again changes nothing', () => {
    expect(columns()).not.toContain('replaced_link');
    const before = readings();
    initializeSchema();
    expect(columns()).toContain('replaced_link');
    expect(readings()).toEqual(before);
    expect([count('price_history WHERE replaced_link IS NOT NULL'), count('replaced_links')]).toEqual([0, 0]);
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 49').run();
    initializeSchema();
    expect(readings()).toEqual(before);
  });

  // An older build only deletes the row: what goes with it is the database's doing.
  it.each([
    ['a store: its earlier links go, a link that was a mistake stays one', 'DELETE FROM tracker_urls WHERE id = @store', 1, 7],
    ['the item: everything goes', 'DELETE FROM trackers WHERE id = @tracker', 0, 0],
    ['the account: everything goes', 'DELETE FROM users WHERE id = 1', 0, 0],
  ])('an older build deletes %s', (_, sql, links, rows) => {
    initializeSchema();
    change('https://wrong.example/thing');
    change('https://shop.example/lamp');
    const store = change('https://b.example/lamp');
    expect(getDb().prepare('SELECT url, store_id FROM replaced_links ORDER BY id').all())
      .toEqual([{ url: 'https://wrong.example/thing', store_id: null }, { url: 'https://shop.example/lamp', store_id: store }]);
    getDb().prepare(sql).run({ store, tracker: trackerId });
    expect([count('replaced_links'), count('price_history')]).toEqual([links, rows]);
    expect(count('price_history WHERE replaced_link IS NOT NULL')).toBe(links);
    expect(getDb().pragma('foreign_key_check')).toEqual([]);
  });

  it('a line that goes finds its readings by the index, not by reading every price', () => {
    initializeSchema();
    const plan = getDb().prepare('EXPLAIN QUERY PLAN UPDATE price_history SET replaced_link = NULL WHERE replaced_link = ?').all(1) as { detail: string }[];
    expect(plan.map(p => p.detail).join()).toContain('idx_price_history_replaced_link');
  });
});
