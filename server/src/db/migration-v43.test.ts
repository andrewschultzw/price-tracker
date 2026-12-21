import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createInviteCode, deleteUser, getInviteByCode, markInviteUsed } from './user-queries.js';

/**
 * Migration v43: invite_codes' foreign keys get ON DELETE rules, so deleting
 * a user who made or used an invite no longer fails. Made-up users only.
 */

type Invite = { id: number; code: string; created_by: number | null; used_by: number | null };
const invites = (): Invite[] =>
  getDb().prepare('SELECT id, code, created_by, used_by FROM invite_codes ORDER BY id').all() as Invite[];

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

/** The table as v1 made it, with its rows and AUTOINCREMENT counter kept: a build before v43. */
function restoreV1Table(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE invite_codes_v1 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      created_by INTEGER REFERENCES users(id),
      used_by INTEGER REFERENCES users(id),
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO invite_codes_v1 SELECT id, code, created_by, used_by, expires_at, created_at FROM invite_codes;
    UPDATE sqlite_sequence SET seq = (SELECT seq FROM sqlite_sequence WHERE name = 'invite_codes') WHERE name = 'invite_codes_v1';
    DROP TABLE invite_codes;
    ALTER TABLE invite_codes_v1 RENAME TO invite_codes;
    CREATE INDEX idx_invite_codes_created_by ON invite_codes(created_by);
    CREATE INDEX idx_invite_codes_used_by ON invite_codes(used_by);
  `);
  db.prepare('DELETE FROM schema_migrations WHERE version = 43').run();
}

const seq = () => (getDb().prepare("SELECT seq FROM sqlite_sequence WHERE name = 'invite_codes'").all() as { seq: number }[]);

describe('migration v43: invite_codes foreign keys', () => {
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

  it('before it, deleting a user who used an invite fails; after it, rows, ids and the counter are kept', () => {
    const admin = seedUser('admin@example.test');
    const pat = seedUser('pat@example.test');
    const used = createInviteCode(admin);
    markInviteUsed(used.code, pat);
    const open = createInviteCode(admin);
    const gone = createInviteCode(admin);
    getDb().prepare('DELETE FROM invite_codes WHERE id = ?').run(gone.id); // the counter stays past it
    restoreV1Table();
    expect(() => getDb().prepare('DELETE FROM users WHERE id = ?').run(pat)).toThrow(/FOREIGN KEY/);

    runMigrations();

    expect(invites()).toEqual([
      { id: used.id, code: used.code, created_by: admin, used_by: pat },
      { id: open.id, code: open.code, created_by: admin, used_by: null },
    ]);
    expect(seq()).toEqual([{ seq: gone.id }]);
    // The next invite gets a new id, never the deleted one's.
    expect(createInviteCode(admin).id).toBe(gone.id + 1);
    const fks = getDb().prepare('PRAGMA foreign_key_list(invite_codes)').all() as { from: string; on_delete: string }[];
    expect(Object.fromEntries(fks.map(f => [f.from, f.on_delete]))).toEqual({ created_by: 'SET NULL', used_by: 'CASCADE' });
    const indexes = (getDb().prepare('PRAGMA index_list(invite_codes)').all() as { name: string }[]).map(i => i.name);
    expect(indexes).toEqual(expect.arrayContaining(['idx_invite_codes_created_by', 'idx_invite_codes_used_by']));
    expect(getDb().prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('still runs when an invite names a user who is gone (deleted with foreign keys off)', () => {
    const admin = seedUser('admin@example.test');
    const keep = seedUser('keep@example.test');
    const usedByKept = createInviteCode(admin);
    markInviteUsed(usedByKept.code, keep);
    const fromGone = createInviteCode(admin);
    const usedByGone = createInviteCode(admin);
    markInviteUsed(usedByGone.code, keep);
    restoreV1Table();
    const db = getDb();
    // As a hand-made delete in the sqlite3 shell would leave them.
    db.pragma('foreign_keys = OFF');
    db.prepare('UPDATE invite_codes SET created_by = 9001 WHERE id = ?').run(fromGone.id);
    db.prepare('UPDATE invite_codes SET used_by = 9002 WHERE id = ?').run(usedByGone.id);
    db.pragma('foreign_keys = ON');

    runMigrations();

    expect(invites()).toEqual([
      { id: usedByKept.id, code: usedByKept.code, created_by: admin, used_by: keep },
      { id: fromGone.id, code: fromGone.code, created_by: null, used_by: null },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    // Its id is not handed out again.
    expect(createInviteCode(admin).id).toBe(usedByGone.id + 1);
  });

  it('runs on an empty table, and a second run changes nothing', () => {
    restoreV1Table();
    runMigrations();
    expect(invites()).toEqual([]);
    runMigrations();
    const admin = seedUser('admin@example.test');
    expect(createInviteCode(admin).id).toBe(1);
  });
});

describe('deleting a user, with v43', () => {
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

  it('who used an invite: the user and that invite go, and its code cannot sign anyone up again', () => {
    const admin = seedUser('admin@example.test');
    const pat = seedUser('pat@example.test');
    const used = createInviteCode(admin);
    markInviteUsed(used.code, pat);
    expect(deleteUser(pat)).toBe(true);
    // Gone, not reopened: SET NULL here would have made the code valid again.
    expect(getInviteByCode(used.code)).toBeUndefined();
  });

  it('who made invites: used ones stay with no inviter, unused ones go', () => {
    const inviter = seedUser('inviter@example.test');
    const pat = seedUser('pat@example.test');
    const used = createInviteCode(inviter);
    markInviteUsed(used.code, pat);
    const open = createInviteCode(inviter);
    const other = createInviteCode(pat);
    expect(deleteUser(inviter)).toBe(true);
    expect(invites()).toEqual([
      { id: used.id, code: used.code, created_by: null, used_by: pat },
      { id: other.id, code: other.code, created_by: pat, used_by: null },
    ]);
    expect(getInviteByCode(open.code)).toBeUndefined();
  });

  it('an unknown id deletes nothing', () => {
    const inviter = seedUser('inviter@example.test');
    createInviteCode(inviter);
    expect(deleteUser(inviter + 100)).toBe(false);
    expect(invites()).toHaveLength(1);
  });
});
