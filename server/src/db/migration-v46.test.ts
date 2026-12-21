import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** Migration v46: users.last_seen_at, paused_at, paused_reason, inactivity_reminded_at. Made-up values only. */

const V46_COLUMNS = ['last_seen_at', 'paused_at', 'paused_reason', 'inactivity_reminded_at'];

describe('migration v46: last seen and the paused state', () => {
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

  const addUser = (email: string) => Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name) VALUES (?, 'h', 'Someone')`,
  ).run(email).lastInsertRowid);

  /** Back to a database from before v46, with these users on it. */
  function beforeV46(...emails: string[]): void {
    const db = getDb();
    for (const c of V46_COLUMNS) db.exec(`ALTER TABLE users DROP COLUMN ${c}`);
    for (const e of emails) addUser(e);
    db.prepare('DELETE FROM schema_migrations WHERE version = 46').run();
  }

  it('gives every existing user the deploy time as last seen, and nobody paused or reminded', () => {
    beforeV46('old-1@example.test', 'old-2@example.test');
    const before = Date.now();
    runMigrations();
    const rows = getDb().prepare('SELECT last_seen_at, paused_at, paused_reason, inactivity_reminded_at FROM users').all() as
      { last_seen_at: string; paused_at: null; paused_reason: null; inactivity_reminded_at: null }[];
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({ paused_at: null, paused_reason: null, inactivity_reminded_at: null });
      // SQLite's datetime('now'), UTC, to the second.
      expect(r.last_seen_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      const at = Date.parse(r.last_seen_at.replace(' ', 'T') + 'Z');
      expect(at).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
      expect(at).toBeLessThanOrEqual(Date.now());
    }
  });

  it('leaves a user made afterwards with no last seen until their first request', () => {
    addUser('new@example.test');
    expect(getDb().prepare('SELECT last_seen_at FROM users').get()).toEqual({ last_seen_at: null });
  });

  it("allows only 'inactive' or 'link' as the reason", () => {
    const id = addUser('pat@example.test');
    const setReason = (r: string) => getDb().prepare('UPDATE users SET paused_reason = ? WHERE id = ?').run(r, id);
    setReason('inactive');
    setReason('link');
    expect(() => setReason('bogus')).toThrow(/CHECK/);
  });

  it('is idempotent, and a rerun keeps the last seen it gave', () => {
    beforeV46('old@example.test');
    runMigrations();
    getDb().prepare(`UPDATE users SET last_seen_at = '2026-01-02 03:04:05'`).run();
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 46').run();
    expect(() => runMigrations()).not.toThrow();
    expect(getDb().prepare('SELECT last_seen_at FROM users').get()).toEqual({ last_seen_at: '2026-01-02 03:04:05' });
  });
});
