import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import dns from 'dns';

vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { addItem, KEEP_DAYS, lookUp, sweepAppAdds, undoItem } from '../app-keys/adds.js';
import { createAppKey, type AppKeyRef } from '../app-keys/keys.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from './connection.js';
import { createTracker } from './queries.js';
import { initializeSchema } from './schema.js';

// Made-up data only.
const LAMP = 'https://shop.example/lamp';
let key: AppKeyRef;
beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(Buffer.alloc(32, 7).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('ann@household.example', 'h', 'Ann')").run();
  vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => cb(null, [{ address: '203.0.114.10', family: 4 }])) as typeof dns.lookup);
  const made = createAppKey(1, 'Helper');
  if (!made.ok) throw new Error('no key');
  key = { id: made.summary.id, userId: 1 };
});
afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});

const adds = () => getDb().prepare('SELECT ref, outcome, tracker_id, store_id FROM app_key_adds ORDER BY id').all();
const add = (ref: string, link = LAMP) => addItem(key, ref, { link, target: null, currency: null });

describe('migration v54: what another app added', () => {
  it('adds an empty table and an empty column, and writes no other row; again changes nothing', () => {
    createTracker({ name: 'Lamp', url: LAMP, user_id: 1 });
    const db = getDb();
    db.exec('DROP TABLE app_key_adds; ALTER TABLE users DROP COLUMN last_add_at; DELETE FROM schema_migrations WHERE version = 54');
    const rows = () => ['users', 'trackers', 'tracker_urls', 'app_keys'].map(t => db.prepare(`SELECT * FROM ${t}`).all()) as Record<string, unknown>[][];
    const before = rows();
    initializeSchema();
    const after = rows();
    expect(after).toEqual([before[0].map(u => ({ ...u, last_add_at: null })), ...before.slice(1)]);
    expect(adds()).toEqual([]);
    db.prepare('DELETE FROM schema_migrations WHERE version = 54').run();
    initializeSchema();
    expect(rows()).toEqual(after);
  });

  it('what a build before it deletes leaves the lines as they should be', async () => {
    await add('send-0001');
    await add('send-0002', 'https://shop.example/mug');
    const db = getDb();
    const [first, second] = adds() as Array<{ tracker_id: number; store_id: number }>;
    // A store, and an item.
    db.prepare('DELETE FROM tracker_urls WHERE id = ?').run(first.store_id);
    db.prepare('DELETE FROM trackers WHERE id = ?').run(second.tracker_id);
    expect(adds()).toEqual([
      { ref: 'send-0001', outcome: 'added', tracker_id: first.tracker_id, store_id: null },
      { ref: 'send-0002', outcome: 'added', tracker_id: null, store_id: null },
    ]);
    expect(undoItem(key, 'send-0001')).toMatchObject({ refused: 'touched' });
    expect(lookUp(key, 'send-0002')).toMatchObject({ item: { state: 'removed' } });
    expect(undoItem(key, 'send-0002')).toMatchObject({ item: { state: 'removed' } });
    // The account.
    db.prepare('DELETE FROM users').run();
    expect(adds()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('the daily sweep takes old lines without an item, and no other', async () => {
    await add('send-0001');
    await add('send-0002', 'https://shop.example/mug');
    for (const ref of ['send-0002', 'send-0003', 'send-0004']) undoItem(key, ref);
    const old = new Date(Date.now() - (KEEP_DAYS + 1) * 86_400_000).toISOString();
    getDb().prepare("UPDATE app_key_adds SET created_at = ? WHERE ref <> 'send-0004'").run(old);
    // Undone lately, however old the add is.
    getDb().prepare("UPDATE app_key_adds SET undone_at = ? WHERE ref = 'send-0003'").run(old);
    expect(sweepAppAdds()).toBe(1);
    expect((adds() as Array<{ ref: string }>).map(a => a.ref)).toEqual(['send-0001', 'send-0002', 'send-0004']);
    expect(getDb().prepare('SELECT COUNT(*) FROM trackers').pluck().get()).toBe(1);
  });
});
