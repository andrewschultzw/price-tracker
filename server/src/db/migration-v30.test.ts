import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** Migration v30: feedback_agent_keys. Made-up values only. */

const columns = () =>
  (getDb().prepare('PRAGMA table_info(feedback_agent_keys)').all() as { name: string; notnull: number }[]);

const insert = (hash: string, by: number | null = null) =>
  getDb().prepare(
    'INSERT INTO feedback_agent_keys (key_hash, prefix, created_at, created_by) VALUES (?, ?, ?, ?)',
  ).run(hash, 'ptfa_abc', '2026-12-01T10:00:00.000Z', by);

describe('migration v30: feedback_agent_keys', () => {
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

  it('creates the table with no plain-key column and no user link beyond who made it', () => {
    expect(columns().map(c => c.name)).toEqual(['id', 'key_hash', 'prefix', 'created_at', 'created_by', 'last_used_at', 'revoked_at']);
    expect(columns().filter(c => c.notnull).map(c => c.name)).toEqual(['key_hash', 'prefix', 'created_at']);
  });

  it('keeps hashes unique, and keeps a key whose creator is deleted', () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('a@example.test', 'h', 'A', 'admin', 1)`,
    ).run().lastInsertRowid);
    insert('a'.repeat(64), userId);
    expect(() => insert('a'.repeat(64))).toThrow(/UNIQUE/);
    getDb().prepare('DELETE FROM users WHERE id = ?').run(userId);
    expect(getDb().prepare('SELECT created_by FROM feedback_agent_keys').all()).toEqual([{ created_by: null }]);
  });

  it('applies on a database from before v30, and re-running is a no-op', () => {
    getDb().exec('DROP TABLE feedback_agent_keys');
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 30').run();
    runMigrations();
    insert('b'.repeat(64));
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 30').run();
    runMigrations();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback_agent_keys').get()).toEqual({ n: 1 });
  });
});
