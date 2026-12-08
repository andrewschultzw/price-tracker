import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/**
 * Migration v23 — tracker health.
 *   - tracker_urls.status admits 'dormant' (writable_schema CHECK widening)
 *   - new columns: dormant_step, next_retry_at, failure_kind,
 *     ai_fallback_day, ai_fallback_count; price_history.source
 *   - sellers auto-paused before v23 (tracker_urls.status = 'paused') move
 *     to dormant, due now
 *   - a tracker paused only because ALL its sellers auto-paused (the
 *     roll-up) is un-paused; a tracker paused by hand stays paused
 */

const OLD_TU_CHECK = `CHECK(status IN ('active', 'paused', 'error', 'blocked'))`;
const NEW_TU_CHECK = `CHECK(status IN ('active', 'paused', 'error', 'blocked', 'dormant'))`;

/** Put the database back to its pre-v23 shape so v23 can run on it. */
function rewindToV22(): void {
  const db = getDb();
  const v = (db.pragma('schema_version') as { schema_version: number }[])[0].schema_version;
  db.unsafeMode(true);
  db.prepare('PRAGMA writable_schema = ON').run();
  db.prepare(
    `UPDATE sqlite_schema SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = 'tracker_urls'`,
  ).run(NEW_TU_CHECK, OLD_TU_CHECK);
  db.prepare('PRAGMA writable_schema = OFF').run();
  db.prepare(`PRAGMA schema_version = ${v + 1}`).run();
  db.unsafeMode(false);
  db.prepare('DELETE FROM schema_migrations WHERE version >= 23').run();
}

function seedUser(): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES ('m@example.com', 'h', 'M', 'user', 1)`,
  ).run().lastInsertRowid);
}

function seedTracker(userId: number, status: string): number {
  return Number(getDb().prepare(
    `INSERT INTO trackers (name, url, user_id, status) VALUES ('T', 'https://example.com/x', ?, ?)`,
  ).run(userId, status).lastInsertRowid);
}

function seedSeller(trackerId: number, status: string, failures = 0): number {
  return Number(getDb().prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position, status, consecutive_failures, last_error, last_checked_at)
     VALUES (?, 'https://example.com/x', 0, ?, ?, ?, datetime('now', '-10 days'))`,
  ).run(trackerId, status, failures, failures ? 'boom' : null).lastInsertRowid);
}

const seller = (id: number) => getDb().prepare('SELECT * FROM tracker_urls WHERE id = ?').get(id) as {
  status: string; dormant_step: number; next_retry_at: string | null; consecutive_failures: number;
};
const trackerStatus = (id: number) =>
  (getDb().prepare('SELECT status FROM trackers WHERE id = ?').get(id) as { status: string }).status;

describe('migration v23 — dormant state and failure_kind', () => {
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

  it('adds the new columns', () => {
    const tu = (getDb().pragma('table_info(tracker_urls)') as { name: string }[]).map(c => c.name);
    expect(tu).toEqual(expect.arrayContaining(
      ['dormant_step', 'next_retry_at', 'failure_kind', 'ai_fallback_day', 'ai_fallback_count'],
    ));
    const ph = (getDb().pragma('table_info(price_history)') as { name: string }[]).map(c => c.name);
    expect(ph).toContain('source');
  });

  it("widens an old tracker_urls CHECK to admit 'dormant' and still rejects junk", () => {
    rewindToV22();
    const trackerId = seedTracker(seedUser(), 'active');
    expect(() => seedSeller(trackerId, 'dormant')).toThrow(/CHECK constraint/);

    runMigrations();
    expect(() => seedSeller(trackerId, 'dormant')).not.toThrow();
    expect(() => seedSeller(trackerId, 'sleepy')).toThrow(/CHECK constraint/);
    expect(() =>
      getDb().prepare(`UPDATE tracker_urls SET failure_kind = 'gremlins'`).run(),
    ).toThrow(/CHECK constraint/);
  });

  it('moves auto-paused sellers to dormant, due now, keeping their history', () => {
    rewindToV22();
    const userId = seedUser();
    const trackerId = seedTracker(userId, 'active');
    const autoPaused = seedSeller(trackerId, 'paused', 3);
    const healthy = seedSeller(trackerId, 'active');
    getDb().prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price) VALUES (?, ?, 10)')
      .run(trackerId, autoPaused);

    runMigrations();

    const s = seller(autoPaused);
    expect(s.status).toBe('dormant');
    expect(s.dormant_step).toBe(1);
    expect(s.consecutive_failures).toBe(3);
    // Due within the next hour, spread by seller id (seller id % 60 minutes).
    const dueInMs = new Date(s.next_retry_at!.replace(' ', 'T') + 'Z').getTime() - Date.now();
    expect(dueInMs).toBeGreaterThan((autoPaused % 60) * 60_000 - 5_000);
    expect(dueInMs).toBeLessThanOrEqual((autoPaused % 60) * 60_000 + 1_000);
    expect(seller(healthy).status).toBe('active');
    expect(
      (getDb().prepare('SELECT COUNT(*) AS n FROM price_history WHERE tracker_url_id = ?').get(autoPaused) as { n: number }).n,
    ).toBe(1);
  });

  it('un-pauses a tracker whose sellers were ALL auto-paused (the roll-up)', () => {
    rewindToV22();
    const trackerId = seedTracker(seedUser(), 'paused');
    seedSeller(trackerId, 'paused', 3);
    seedSeller(trackerId, 'paused', 5);

    runMigrations();
    expect(trackerStatus(trackerId)).toBe('error');
  });

  it('keeps a manual pause: paused tracker with a seller that was not auto-paused', () => {
    rewindToV22();
    const userId = seedUser();
    const manual = seedTracker(userId, 'paused');
    seedSeller(manual, 'active');
    const manualMixed = seedTracker(userId, 'paused');
    const dormantUnderManual = seedSeller(manualMixed, 'paused', 3);
    seedSeller(manualMixed, 'error', 1);

    runMigrations();
    expect(trackerStatus(manual)).toBe('paused');
    expect(trackerStatus(manualMixed)).toBe('paused');
    // The seller still moves to dormant, but the paused tracker keeps the
    // scheduler away from it until Andy resumes.
    expect(seller(dormantUnderManual).status).toBe('dormant');
  });

  it('keeps a pre-v4 manual pause: v4 copied the paused status onto the first seller', () => {
    rewindToV22();
    const userId = seedUser();
    // Migration v4 created the position-0 seller with tracker status copied
    // and the tracker's (zero) failure count.
    const copied = seedTracker(userId, 'paused');
    const copiedSeller = seedSeller(copied, 'paused', 0);
    // Same, but a later manual Check Now failed twice: still under the
    // auto-pause threshold, still a manual pause.
    const copiedWithFailures = seedTracker(userId, 'paused');
    const copiedSeller2 = seedSeller(copiedWithFailures, 'paused', 2);

    runMigrations();

    expect(trackerStatus(copied)).toBe('paused');
    expect(seller(copiedSeller).status).toBe('active');
    expect(seller(copiedSeller).next_retry_at).toBeNull();
    expect(trackerStatus(copiedWithFailures)).toBe('paused');
    expect(seller(copiedSeller2).status).toBe('active');
  });

  it('spreads the migrated sellers over the next hour instead of all due at once', () => {
    rewindToV22();
    const trackerId = seedTracker(seedUser(), 'active');
    const ids = Array.from({ length: 5 }, () => seedSeller(trackerId, 'paused', 3));
    runMigrations();
    const due = new Set(ids.map(id => seller(id).next_retry_at));
    expect(due.size).toBe(5);
  });

  it('leaves purchased trackers alone', () => {
    rewindToV22();
    const trackerId = seedTracker(seedUser(), 'purchased');
    seedSeller(trackerId, 'paused', 3);
    runMigrations();
    expect(trackerStatus(trackerId)).toBe('purchased');
  });

  it('is a no-op on a fresh install', () => {
    const trackerId = seedTracker(seedUser(), 'paused');
    seedSeller(trackerId, 'active');
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 23').run();
    runMigrations();
    expect(trackerStatus(trackerId)).toBe('paused');
  });
});
