import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { addPriceRecord, addTrackerUrl, createTracker, getTrackerUrlsForTracker } from './queries.js';

// Made-up data only.
beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')").run();
  const t = createTracker({ name: 'lamp', url: 'https://shop.example/lamp', user_id: 1 });
  addTrackerUrl(t.id, 'https://other.example/lamp');
  addPriceRecord(t.id, 45, 'USD', getTrackerUrlsForTracker(t.id)[0].id, 'json-ld');
  // As a build with v50 leaves it.
  db.exec('DROP TABLE tracker_pictures; DELETE FROM schema_migrations WHERE version = 51');
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

const everything = () => (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('tracker_pictures', 'schema_migrations') ORDER BY name").pluck().all() as string[])
  .map(name => [name, getDb().prepare(`SELECT * FROM "${name}"`).all()]);

describe('migration v51: product pictures', () => {
  it('adds one empty table and writes no existing row; starting again keeps what is in it', () => {
    const before = everything();
    initializeSchema();
    expect(everything()).toEqual(before);
    expect(getDb().prepare('SELECT * FROM tracker_pictures').all()).toEqual([]);

    const [store] = getTrackerUrlsForTracker(1);
    getDb().prepare("INSERT INTO tracker_pictures (store_id, tracker_id, next_try_at) VALUES (?, 1, 'x')").run(store.id);
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 51').run();
    initializeSchema();
    expect(getDb().prepare('SELECT COUNT(*) FROM tracker_pictures').pluck().get()).toBe(1);
  });

  it('a line goes with its store and with its item, whoever deletes them', () => {
    initializeSchema();
    const count = () => getDb().prepare('SELECT COUNT(*) FROM tracker_pictures').pluck().get();
    for (const s of getTrackerUrlsForTracker(1)) {
      getDb().prepare("INSERT INTO tracker_pictures (store_id, tracker_id, next_try_at) VALUES (?, 1, 'x')").run(s.id);
    }
    getDb().prepare('DELETE FROM tracker_urls WHERE id = ?').run(getTrackerUrlsForTracker(1)[1].id);
    expect(count()).toBe(1);
    getDb().prepare('DELETE FROM trackers').run();
    expect(count()).toBe(0);
  });
});
