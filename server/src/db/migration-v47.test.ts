import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** Migration v47: users.pause_token_hash and pause_token_expires_at. Made-up values only. */

describe('migration v47: the pause link', () => {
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

  it('adds the columns to a database from before it, with no link for anyone', () => {
    const db = getDb();
    db.exec('DROP INDEX idx_users_pause_token_hash');
    db.exec('ALTER TABLE users DROP COLUMN pause_token_hash');
    db.exec('ALTER TABLE users DROP COLUMN pause_token_expires_at');
    addUser('old@example.test');
    db.prepare('DELETE FROM schema_migrations WHERE version = 47').run();
    runMigrations();
    expect(db.prepare('SELECT pause_token_hash, pause_token_expires_at FROM users').get())
      .toEqual({ pause_token_hash: null, pause_token_expires_at: null });
  });

  it('allows one user per link hash, and any number with none', () => {
    const a = addUser('a@example.test');
    const b = addUser('b@example.test');
    addUser('c@example.test');
    const set = (id: number, h: string) => getDb().prepare('UPDATE users SET pause_token_hash = ? WHERE id = ?').run(h, id);
    set(a, 'f'.repeat(64));
    expect(() => set(b, 'f'.repeat(64))).toThrow(/UNIQUE/);
  });

  it('is idempotent', () => {
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 47').run();
    expect(() => runMigrations()).not.toThrow();
  });
});
