import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createInviteCode, markInviteUsed } from './user-queries.js';

/**
 * Migration v45: an unused invite whose inviter was deleted before v43 (kept
 * with no inviter, or a link to no one) can't sign anyone up any more.
 * Made-up users only.
 */

const codes = (): string[] =>
  (getDb().prepare('SELECT code FROM invite_codes ORDER BY id').all() as { code: string }[]).map(r => r.code);

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

function rerunV45(): void {
  getDb().prepare('DELETE FROM schema_migrations WHERE version = 45').run();
  runMigrations();
}

describe('migration v45: unused invites whose inviter is gone', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it('are dropped; a live inviter\'s invites and every used one stay; a second run changes nothing', () => {
    const pat = seedUser('pat@example.test');
    const sam = seedUser('sam@example.test');
    const live = createInviteCode(pat);                 // stays: its inviter is here
    const usedOrphan = createInviteCode(pat);           // stays: used, the record of a sign-up
    markInviteUsed(usedOrphan.code, sam);
    const nullOrphan = createInviteCode(pat);           // goes: no inviter
    const danglingOrphan = createInviteCode(pat);       // goes: its inviter id names no one
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    db.prepare('UPDATE invite_codes SET created_by = NULL WHERE id IN (?, ?)').run(usedOrphan.id, nullOrphan.id);
    db.prepare('UPDATE invite_codes SET created_by = 9999 WHERE id = ?').run(danglingOrphan.id);

    rerunV45();
    expect(codes()).toEqual([live.code, usedOrphan.code]);

    rerunV45();
    expect(codes()).toEqual([live.code, usedOrphan.code]);
  });
});
