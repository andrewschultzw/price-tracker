import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, getNotificationHistory } from './queries.js';

// Made-up users, stores and products only: this repo is public.
function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'T', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

const sellerOf = (trackerId: number): number =>
  (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(trackerId) as { id: number }).id;

function alert(trackerId: number, sellerId: number | null, pageKey: string | null, sentAt: string): void {
  getDb().prepare(
    `INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, sent_at, page_key)
     VALUES (?, ?, 41.5, 50, ?, ?)`,
  ).run(trackerId, sellerId, sentAt, pageKey);
}

describe("getNotificationHistory: each alert's currency", () => {
  let user: number;

  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    user = seedUser('h@example.test');
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it('the page it was read on, else its seller, else its tracker', () => {
    const t = createTracker({ name: 'Made-up kettle', url: 'https://go.example/r/kettle', user_id: user });
    const seller = sellerOf(t.id);
    getDb().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run('amazon.ca/dp/B0MADEUP04', t.id);
    // Read on a pound page, though the seller link is a US one.
    alert(t.id, seller, 'ebay.co.uk/itm/123456789', '2026-01-03 00:00:00');
    // No page key: the seller's own key (set below) decides.
    alert(t.id, seller, null, '2026-01-02 00:00:00');
    // No seller (deleted): the tracker's key decides.
    alert(t.id, null, null, '2026-01-01 00:00:00');
    getDb().prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?').run('amazon.de/dp/B0MADEUP02', seller);

    const rows = getNotificationHistory(user);

    expect(rows.map(r => r.currency)).toEqual(['GBP', 'EUR', 'CAD']);
    // The keys used to decide stay on the server.
    expect(Object.keys(rows[0])).not.toContain('seller_key');
    expect(Object.keys(rows[0])).not.toContain('tracker_key');
  });

  it('a US store reads dollars; the tracker filter and the owner still hold', () => {
    const us = createTracker({ name: 'Made-up lamp', url: 'https://shop.example/products/lamp', user_id: user });
    const other = createTracker({ name: 'Made-up mug', url: 'https://www.amazon.co.uk/dp/B0MADEUP05', user_id: user });
    const stranger = createTracker({ name: 'Made-up fan', url: 'https://shop.example/products/fan', user_id: seedUser('s@example.test') });
    alert(us.id, sellerOf(us.id), null, '2026-01-02 00:00:00');
    alert(other.id, sellerOf(other.id), null, '2026-01-01 00:00:00');
    alert(stranger.id, sellerOf(stranger.id), null, '2026-01-01 00:00:00');

    expect(getNotificationHistory(user, us.id).map(r => [r.tracker_id, r.currency])).toEqual([[us.id, 'USD']]);
    expect(getNotificationHistory(user).map(r => r.currency)).toEqual(['USD', 'GBP']);
    expect(getNotificationHistory(user, stranger.id)).toEqual([]);
  });
});
