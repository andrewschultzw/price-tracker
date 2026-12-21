import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { runMigrations } from './migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, addTrackerUrl } from './queries.js';

/**
 * Migration v44: readings stored before fix/regional-currency-rest all say
 * 'USD'. Each gets its store's currency: the page it was read on, else its
 * seller's (the page it reached, else its link), else its tracker's key.
 * Made-up stores and users only.
 */

const currencies = (trackerId: number): string[] =>
  (getDb().prepare('SELECT currency FROM price_history WHERE tracker_id = ? ORDER BY id').all(trackerId) as { currency: string }[])
    .map(r => r.currency);

function reading(trackerId: number, sellerId: number | null, pageKey: string | null, price: number): void {
  getDb().prepare(
    `INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, page_key)
     VALUES (?, ?, ?, 'USD', 'json-ld', ?)`,
  ).run(trackerId, sellerId, price, pageKey);
}

function rerunV44(): void {
  getDb().prepare('DELETE FROM schema_migrations WHERE version = 44').run();
  runMigrations();
}

describe("migration v44: older readings get their store's currency", () => {
  let user: number;

  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    user = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('m@example.test', 'h', 'M', 'user', 1)`,
    ).run().lastInsertRowid);
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it('the page read on, else the seller, else the tracker; prices untouched; a second run changes nothing', () => {
    const t = createTracker({ name: 'Made-up kettle', url: 'https://go.example/r/kettle', user_id: user });
    getDb().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run('amazon.ca/dp/B0MADEUP04', t.id);
    const primary = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t.id) as { id: number }).id;
    const de = addTrackerUrl(t.id, 'https://www.amazon.de/dp/B0MADEUP02').id;
    const share = addTrackerUrl(t.id, 'https://amzn.eu/d/madeup5').id;
    getDb().prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?').run('www.amazon.fr/dp/B0MADEUP05', share);

    reading(t.id, primary, 'www.amazon.co.uk/dp/B0MADEUP01', 30); // read on a pound page
    reading(t.id, de, '', 31);                                    // no page: its seller's link
    reading(t.id, null, '', 32);                                  // seller deleted: the tracker's key
    reading(t.id, primary, 'shop.example/products/kettle', 33);   // a US page stays USD
    reading(t.id, share, '', 34);                                 // no page: the page its seller reached

    rerunV44();
    expect(currencies(t.id)).toEqual(['GBP', 'EUR', 'CAD', 'USD', 'EUR']);
    expect((getDb().prepare('SELECT SUM(price) AS s FROM price_history').get() as { s: number }).s).toBe(160);

    // Again: nothing to change.
    const before = getDb().prepare('SELECT id, currency FROM price_history ORDER BY id').all();
    rerunV44();
    expect(getDb().prepare('SELECT id, currency FROM price_history ORDER BY id').all()).toEqual(before);
  });

  it('a US tracker with US sellers keeps USD', () => {
    const t = createTracker({ name: 'Made-up lamp', url: 'https://shop.example/products/lamp', user_id: user });
    const s = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t.id) as { id: number }).id;
    reading(t.id, s, null, 20);
    reading(t.id, s, 'shop.example/products/lamp', 21);
    rerunV44();
    expect(currencies(t.id)).toEqual(['USD', 'USD']);
  });
});
