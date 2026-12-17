import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/** Migration v33: password_reset_requests and users.email_verified_at. Made-up values only. */

describe('migration v33: password reset requests', () => {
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
  const addRequest = (userId: number, status: string) => getDb().prepare(`
    INSERT INTO password_reset_requests (user_id, status, requested_at, last_requested_at)
    VALUES (?, ?, '2026-12-16T00:00:00.000', '2026-12-16T00:00:00.000')
  `).run(userId, status);

  it('keeps existing users on a database from before it, with no verified email', () => {
    const db = getDb();
    addUser('old@example.test');
    db.exec('DROP TABLE password_reset_requests');
    db.exec('ALTER TABLE users DROP COLUMN email_verified_at');
    db.prepare('DELETE FROM schema_migrations WHERE version = 33').run();

    runMigrations();

    expect(db.prepare(`SELECT email, email_verified_at FROM users`).get()).toEqual({ email: 'old@example.test', email_verified_at: null });
    expect(db.prepare('SELECT COUNT(*) AS n FROM password_reset_requests').get()).toEqual({ n: 0 });
  });

  it('allows one open request per user, and any number of closed ones', () => {
    const userId = addUser('pat@example.test');
    addRequest(userId, 'pending');
    expect(() => addRequest(userId, 'approved')).toThrow(/UNIQUE/);
    addRequest(userId, 'denied');
    addRequest(userId, 'expired');
  });

  it('refuses an unknown status, and deletes requests with their user', () => {
    const userId = addUser('pat@example.test');
    expect(() => addRequest(userId, 'bogus')).toThrow(/CHECK/);
    addRequest(userId, 'pending');
    getDb().prepare('DELETE FROM users WHERE id = ?').run(userId);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM password_reset_requests').get()).toEqual({ n: 0 });
  });

  it('is idempotent', () => {
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 33').run();
    expect(() => runMigrations()).not.toThrow();
  });
});
