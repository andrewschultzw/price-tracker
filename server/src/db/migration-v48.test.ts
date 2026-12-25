import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { setCountAllConditions } from './condition-changes.js';
import { addTrackerUrl, createTracker, updateTrackerUrl, type TrackerUrlCondition } from './queries.js';

/** An item as a build without v48 leaves it: no setting, and the lowest price of every store. */
function oldItem(name: string, stores: Array<[TrackerUrlCondition, number | null]>): number {
  const t = createTracker({ name, url: `https://shop.example/${name}`, user_id: 1, condition: stores[0][0] });
  stores.slice(1).forEach(([c], i) => addTrackerUrl(t.id, `https://other${i}.example/${name}`, c));
  const ids = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? ORDER BY position').all(t.id) as { id: number }[];
  stores.forEach(([, price], i) => updateTrackerUrl(ids[i].id, { last_price: price }));
  const prices = stores.map(s => s[1]).filter((p): p is number => p !== null);
  getDb().prepare('UPDATE trackers SET count_all_conditions = NULL, last_price = ? WHERE id = ?').run(Math.min(...prices), t.id);
  return t.id;
}
const items = () => Object.fromEntries((getDb().prepare('SELECT name, last_price, count_all_conditions AS all_count FROM trackers')
  .all() as { name: string; last_price: number | null; all_count: number | null }[]).map(r => [r.name, [r.last_price, r.all_count]]));

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')`).run();
  oldItem('mixed', [['new', 249], ['refurb', 216]]);
  oldItem('all-new', [['new', 100], ['new', 90]]);
  oldItem('all-refurb', [['refurb', 80], ['open_box', 70]]);
  oldItem('new-unpriced', [['new', null], ['warehouse', 50]]);
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

const SETTLED = { mixed: [249, 0], 'all-new': [90, 0], 'all-refurb': [70, 1], 'new-unpriced': [null, 0] };

describe('migration v48: which conditions count', () => {
  it('adds its columns to a database that lacks them', () => {
    const db = getDb();
    const columns = [['trackers', 'count_all_conditions'], ['tracker_urls', 'quiet_price'], ['projects', 'quiet_total'],
      ['notifications', 'condition'], ['price_history', 'condition']] as const;
    // v53's triggers look at trackers, which can't be made again under them.
    db.exec('DROP TRIGGER private_item_makes_no_page; DROP TRIGGER private_item_gets_no_page');
    db.pragma('foreign_keys = OFF');
    for (const [t, c] of columns) {
      // Made again without it: SQLite can't drop a last column with a comment above it.
      const rest = (db.pragma(`table_info(${t})`) as { name: string }[]).map(x => x.name).filter(x => x !== c).join(', ');
      db.exec(`CREATE TABLE old_shape AS SELECT ${rest} FROM ${t}; DROP TABLE ${t}; ALTER TABLE old_shape RENAME TO ${t}`);
    }
    db.prepare('DELETE FROM schema_migrations WHERE version IN (48, 53)').run();
    initializeSchema();
    for (const [t, c] of columns) {
      expect((db.pragma(`table_info(${t})`) as { name: string }[]).map(x => x.name), `${t}.${c}`).toContain(c);
    }
    expect(items()).toEqual(SETTLED);
  });

  it('mixed items count only new, items with no new store count everything, and no alert is written', () => {
    initializeSchema();
    expect(items()).toEqual(SETTLED);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM notifications').get()).toEqual({ c: 0 });
  });

  it('starting again changes no row', () => {
    initializeSchema();
    const rows = () => ['trackers', 'tracker_urls', 'projects', 'settings'].map(t => getDb().prepare(`SELECT * FROM ${t}`).all());
    getDb().prepare(`UPDATE trackers SET updated_at = '2026-01-01 00:00:00'`).run();
    const before = rows();
    initializeSchema();
    expect(rows()).toEqual(before);
  });

  it('after a rollback: items the older build added get a setting, and prices it took from every store are put right', () => {
    initializeSchema();
    oldItem('added', [['refurb', 60]]);
    getDb().prepare(`UPDATE trackers SET last_price = 216 WHERE name = 'mixed'`).run(); // the older build's check
    initializeSchema();
    expect(items()).toEqual({ ...SETTLED, added: [60, 1] });
  });

  it('never touches a setting the user chose', () => {
    initializeSchema();
    for (const t of getDb().prepare('SELECT id, count_all_conditions AS c FROM trackers').all() as { id: number; c: number }[]) {
      setCountAllConditions(t.id, t.c === 0);
    }
    initializeSchema();
    expect(items()).toEqual({ mixed: [216, 1], 'all-new': [90, 1], 'all-refurb': [null, 0], 'new-unpriced': [50, 1] });
  });
});
