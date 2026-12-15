import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';

/**
 * Migration v26 — the patient browser (scheduler/browser-box.ts).
 *
 *   tracker_urls.fetch_via   'server' (default) | 'browser_box'
 *   browser_jobs             one row per page load the box is asked for
 *   browser_box_hosts        per-host pause, deny backoff and ping day
 *   browser_box_state        small key/value (claim pacing, box last seen)
 */

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
});

function seedSeller(): number {
  const db = getDb();
  const userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES ('u@example.com', 'h', 'U', 'admin', 1)`,
  ).run().lastInsertRowid);
  const trackerId = Number(db.prepare(
    `INSERT INTO trackers (name, url, user_id) VALUES ('Bits', 'https://store.example/p/1', ?)`,
  ).run(userId).lastInsertRowid);
  return Number(db.prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position) VALUES (?, 'https://store.example/p/1', 0)`,
  ).run(trackerId).lastInsertRowid);
}

describe('migration v26: patient browser', () => {
  it('sellers default to the server path and only accept the two routes', () => {
    const id = seedSeller();
    const row = getDb().prepare('SELECT fetch_via FROM tracker_urls WHERE id = ?').get(id) as { fetch_via: string };
    expect(row.fetch_via).toBe('server');
    expect(() => getDb().prepare(`UPDATE tracker_urls SET fetch_via = 'elsewhere' WHERE id = ?`).run(id)).toThrow();
    getDb().prepare(`UPDATE tracker_urls SET fetch_via = 'browser_box' WHERE id = ?`).run(id);
  });

  it('allows one open job per seller, any number of finished ones', () => {
    const id = seedSeller();
    const insert = getDb().prepare(
      `INSERT INTO browser_jobs (tracker_url_id, host, state, not_before_ms, created_at_ms, updated_at_ms)
       VALUES (?, 'store.example', ?, 0, 0, 0)`,
    );
    insert.run(id, 'done');
    insert.run(id, 'failed');
    insert.run(id, 'queued');
    expect(() => insert.run(id, 'claimed')).toThrow(/UNIQUE/);
    expect(() => insert.run(id, 'sideways')).toThrow(/CHECK/);
  });

  it("deleting a seller removes its jobs", () => {
    const id = seedSeller();
    getDb().prepare(
      `INSERT INTO browser_jobs (tracker_url_id, host, state, not_before_ms, created_at_ms, updated_at_ms)
       VALUES (?, 'store.example', 'queued', 0, 0, 0)`,
    ).run(id);
    getDb().prepare('DELETE FROM tracker_urls WHERE id = ?').run(id);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM browser_jobs').get()).toEqual({ n: 0 });
  });

  it('is idempotent', () => {
    getDb().prepare('DELETE FROM schema_migrations WHERE version = 26').run();
    expect(() => runMigrations()).not.toThrow();
  });
});
