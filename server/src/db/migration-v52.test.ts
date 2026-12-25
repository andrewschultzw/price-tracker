import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { addPriceRecord, createTracker, getTrackerUrlsForTracker } from './queries.js';

// Made-up data only.
beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')").run();
  for (const name of ['lamp', 'desk']) {
    const t = createTracker({ name, url: `https://shop.example/${name}`, user_id: 1 });
    addPriceRecord(t.id, 45, 'USD', getTrackerUrlsForTracker(t.id)[0].id, 'json-ld');
  }
  // As a build with v51 leaves it.
  db.exec('DROP TABLE item_tags; DELETE FROM schema_migrations WHERE version = 52');
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

const everything = () => (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('item_tags', 'schema_migrations') ORDER BY name").pluck().all() as string[])
  .map(name => [name, getDb().prepare(`SELECT * FROM "${name}"`).all()]);
const tag = (item: number) => getDb().prepare("INSERT INTO item_tags (tracker_id, user_id, tag, tag_key) VALUES (?, 1, 'Garden', 'garden')").run(item);
const tagged = () => getDb().prepare('SELECT tracker_id FROM item_tags ORDER BY tracker_id').pluck().all();

describe('migration v52: tags', () => {
  it('adds one empty table and writes no existing row; starting again keeps what is in it', () => {
    const before = everything();
    initializeSchema();
    expect(everything()).toEqual(before);
    expect(tagged()).toEqual([]);
    tag(1);
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 52').run();
    initializeSchema();
    expect(tagged()).toEqual([1]);
  });

  it('tags go with their item and with their owner, whoever deletes them', () => {
    initializeSchema();
    tag(1);
    tag(2);
    getDb().prepare('DELETE FROM trackers WHERE id = 1').run();
    expect(tagged()).toEqual([2]);
    getDb().prepare('DELETE FROM trackers').run();
    getDb().prepare('DELETE FROM users').run();
    expect(tagged()).toEqual([]);
  });
});
