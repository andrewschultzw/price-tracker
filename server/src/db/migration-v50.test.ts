import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { addNotification, createTracker, getTrackerUrlsForTracker, updateTracker } from './queries.js';

// Made-up data only.
const ADDED = { trackers: ['below_usual_pct', 'any_drop', 'rule_state'], notifications: ['newer_rules'] };
const TABLES = Object.keys(ADDED) as (keyof typeof ADDED)[];
const columns = (table: string) => (getDb().pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name);
const rows = (table: keyof typeof ADDED) =>
  (getDb().prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[])
    .map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !ADDED[table].includes(k))));

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')").run();
  for (const name of ['lamp', 'mug']) {
    const t = createTracker({ name, url: `https://shop.example/${name}`, threshold_price: 40, user_id: 1 });
    addNotification(t.id, 39, 40, 'ntfy', getTrackerUrlsForTracker(t.id)[0].id);
  }
  updateTracker(1, { status: 'paused' });
  // As a build with v49 leaves it. Made again without the columns: SQLite
  // can't drop a last column with a comment above it.
  // v53's triggers look at trackers, which can't be made again under them.
  db.exec('DROP TRIGGER private_item_makes_no_page; DROP TRIGGER private_item_gets_no_page');
  db.pragma('foreign_keys = OFF');
  for (const table of TABLES) {
    const kept = columns(table).filter(c => !ADDED[table].includes(c)).join(', ');
    db.exec(`CREATE TABLE old_shape AS SELECT ${kept} FROM ${table}; DROP TABLE ${table}; ALTER TABLE old_shape RENAME TO ${table}`);
  }
  db.prepare('DELETE FROM schema_migrations WHERE version IN (50, 53)').run();
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('migration v50: two more alert rules', () => {
  it('adds empty columns and changes no row, so nothing is switched on; starting again changes nothing', () => {
    const before = TABLES.map(rows);
    for (let i = 0; i < 2; i++) {
      initializeSchema();
      for (const table of TABLES) {
        expect(columns(table)).toEqual(expect.arrayContaining(ADDED[table]));
        const set = ADDED[table].map(c => `${c} IS NOT NULL`).join(' OR ');
        expect(getDb().prepare(`SELECT COUNT(*) FROM ${table} WHERE ${set}`).pluck().get()).toBe(0);
      }
      expect(TABLES.map(rows)).toEqual(before);
      getDb().prepare('DELETE FROM schema_migrations WHERE version = 50').run();
    }
  });

  it('a new database takes the same values', () => {
    const db = new Database(':memory:');
    _setDbForTesting(db);
    initializeSchema();
    db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')").run();
    createTracker({ name: 'lamp', url: 'https://shop.example/lamp', user_id: 1 });
    expect(() => db.prepare('UPDATE trackers SET any_drop = 2').run()).toThrow(/CHECK/);
    expect(db.prepare('SELECT below_usual_pct, any_drop, rule_state FROM trackers').get()).toEqual({ below_usual_pct: null, any_drop: null, rule_state: null });
  });
});
