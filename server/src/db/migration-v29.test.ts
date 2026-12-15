import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** Migration v29: tracker_urls.failure_kind admits 'not_allowed' and 'internal'. */

const OLD = `CHECK(failure_kind IN ('listing_gone','captcha','blocked','no_price','timeout','network'))`;
const NEW = `CHECK(failure_kind IN ('listing_gone','captcha','blocked','no_price','timeout','network','not_allowed','internal'))`;

/** Put the CHECK back to its v23 form, as on a database from before v29. */
function rewindToV28(): void {
  const db = getDb();
  const v = (db.pragma('schema_version') as { schema_version: number }[])[0].schema_version;
  db.unsafeMode(true);
  db.prepare('PRAGMA writable_schema = ON').run();
  db.prepare(`UPDATE sqlite_schema SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = 'tracker_urls'`).run(NEW, OLD);
  db.prepare('PRAGMA writable_schema = OFF').run();
  db.prepare(`PRAGMA schema_version = ${v + 1}`).run();
  db.unsafeMode(false);
  db.prepare('DELETE FROM schema_migrations WHERE version >= 29').run();
}

function seedSeller(): number {
  const db = getDb();
  const userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('m@example.com', 'h', 'M', 'user', 1)`,
  ).run().lastInsertRowid);
  const trackerId = Number(db.prepare(
    `INSERT INTO trackers (name, url, user_id) VALUES ('T', 'https://example.com/x', ?)`,
  ).run(userId).lastInsertRowid);
  return Number(db.prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position, failure_kind) VALUES (?, 'https://example.com/x', 0, 'timeout')`,
  ).run(trackerId).lastInsertRowid);
}

const setKind = (id: number, kind: string) =>
  getDb().prepare('UPDATE tracker_urls SET failure_kind = ? WHERE id = ?').run(kind, id);

describe('migration v29: failure_kind not_allowed and internal', () => {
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

  it('widens an old CHECK, keeps existing rows, and still rejects junk', () => {
    rewindToV28();
    const id = seedSeller();
    expect(() => setKind(id, 'not_allowed')).toThrow(/CHECK constraint/);

    runMigrations();
    setKind(id, 'not_allowed');
    setKind(id, 'internal');
    setKind(id, 'network');
    expect(() => setKind(id, 'gremlins')).toThrow(/CHECK constraint/);
    expect(getDb().pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  });

  it('a fresh install already admits the new kinds, and re-running is a no-op', () => {
    const id = seedSeller();
    setKind(id, 'not_allowed');
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 29').run();
    runMigrations();
    setKind(id, 'internal');
    const sql = (getDb().prepare(`SELECT sql FROM sqlite_schema WHERE name = 'tracker_urls'`).get() as { sql: string }).sql;
    expect(sql.split("'not_allowed'").length).toBe(2);
  });
});
