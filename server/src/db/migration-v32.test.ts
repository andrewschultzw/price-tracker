import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** Migration v32: users.must_change_password. Made-up values only. */

const userColumns = () =>
  getDb().prepare('PRAGMA table_info(users)').all() as { name: string; notnull: number; dflt_value: string | null }[];

describe('migration v32: users.must_change_password', () => {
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

  it('adds a NOT NULL must_change_password defaulting to 0', () => {
    const col = userColumns().find(c => c.name === 'must_change_password');
    expect(col).toBeDefined();
    expect(col!.notnull).toBe(1);
    expect(col!.dflt_value).toBe('0');
  });

  it('leaves existing users unflagged, keeping their rows', () => {
    // Undo v32 to stand in for a database at v31 with a user in it.
    const db = getDb();
    db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('old@example.test', 'h', 'Old')`).run();
    db.exec('ALTER TABLE users DROP COLUMN must_change_password');
    db.prepare('DELETE FROM schema_migrations WHERE version = 32').run();

    runMigrations();

    const row = db.prepare(`SELECT email, must_change_password FROM users WHERE email = 'old@example.test'`).get();
    expect(row).toEqual({ email: 'old@example.test', must_change_password: 0 });
  });

  it('is idempotent: re-running it on a database that has the column changes nothing', () => {
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 32').run();
    expect(() => runMigrations()).not.toThrow();
    expect(userColumns().filter(c => c.name === 'must_change_password')).toHaveLength(1);
  });
});
