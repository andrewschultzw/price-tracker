import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations, _migrationVersionsForTests } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** Migration v31: users.token_version. Made-up values only. */

const userColumns = () =>
  getDb().prepare('PRAGMA table_info(users)').all() as { name: string; notnull: number; dflt_value: string | null }[];

describe('migration v31: users.token_version', () => {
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

  it('adds a NOT NULL token_version defaulting to 0', () => {
    const col = userColumns().find(c => c.name === 'token_version');
    expect(col).toBeDefined();
    expect(col!.notnull).toBe(1);
    expect(col!.dflt_value).toBe('0');
  });

  it('gives existing users version 0, keeping their rows', () => {
    // Undo v31 to stand in for a database at v30 with a user in it.
    const db = getDb();
    db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('old@example.test', 'h', 'Old')`).run();
    db.exec('ALTER TABLE users DROP COLUMN token_version');
    db.prepare('DELETE FROM schema_migrations WHERE version = 31').run();

    runMigrations();

    const row = db.prepare(`SELECT email, token_version FROM users WHERE email = 'old@example.test'`).get();
    expect(row).toEqual({ email: 'old@example.test', token_version: 0 });
  });
});

describe('migration numbering', () => {
  it('uses each version number once', () => {
    const versions = _migrationVersionsForTests();
    expect(new Set(versions).size).toBe(versions.length);
  });
});
