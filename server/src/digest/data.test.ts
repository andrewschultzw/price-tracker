import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { addTrackerUrl, createTracker, refreshTrackerAggregates } from '../db/queries.js';
import { gatherDigestData } from './data.js';

describe('gatherDigestData: needs-attention detail', () => {
  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it.each([
    ['no_price', "We can't find a price on this page. Check that the link opens the product."],
    ['timeout', "We couldn't load this page."],
    [null, "We can't check this page."],
    ['no_price', "This link led to another shop, so we didn't read it.", 'That link left the shop.'],
  ])('says in plain words what happened (%s), never the raw error', (kind, words, error = 'raw detail') => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active)
       VALUES ('d@example.com', 'h', 'D', 'user', 1)`,
    ).run().lastInsertRowid);
    const tracker = createTracker({ name: 'Log splitter', url: 'https://shop.example/products/acme', user_id: userId });
    getDb().prepare(`UPDATE tracker_urls SET status = 'dormant', last_error = ?, consecutive_failures = 3, failure_kind = ?,
      last_checked_at = '2026-01-01 14:00:00' WHERE tracker_id = ?`).run(error, kind, tracker.id);
    refreshTrackerAggregates(tracker.id);

    const data = gatherDigestData(userId, Date.UTC(2026, 0, 2, 15, 0));

    expect(data.attention).toEqual([{ tracker_id: tracker.id, name: 'Log splitter', detail: words, daysSince: 1 }]);
  });

  it('an item with several stores: they can fail for different reasons, so it says where to look', () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active)
       VALUES ('s@example.com', 'h', 'S', 'user', 1)`,
    ).run().lastInsertRowid);
    const tracker = createTracker({ name: 'Made-up kettle', url: 'https://shop.example/kettle', user_id: userId });
    const second = addTrackerUrl(tracker.id, 'https://shop2.example/kettle').id;
    const fail = getDb().prepare("UPDATE tracker_urls SET status = 'dormant', consecutive_failures = 3, last_error = 'raw detail', failure_kind = ? WHERE tracker_id = ? AND (id = ?) = ?");
    fail.run('timeout', tracker.id, second, 0);
    fail.run('listing_gone', tracker.id, second, 1);
    refreshTrackerAggregates(tracker.id);
    expect(gatherDigestData(userId, Date.now()).attention.map(a => a.detail))
      .toEqual(["The stores this item's price comes from can't be read right now. Open the item to see why."]);
  });

  it('an item its owner paused is not listed, however often it had failed', () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active)
       VALUES ('q@example.com', 'h', 'Q', 'user', 1)`,
    ).run().lastInsertRowid);
    const tracker = createTracker({ name: 'Made-up lamp', url: 'https://shop.example/lamp', user_id: userId });
    getDb().prepare("UPDATE trackers SET status = 'paused', consecutive_failures = 5, last_error = 'x' WHERE id = ?").run(tracker.id);
    expect(gatherDigestData(userId, Date.now()).attention).toEqual([]);
  });

  it("gives each tracker its store's currency; a share link goes by its resolved key", () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active)
       VALUES ('c@example.com', 'h', 'C', 'user', 1)`,
    ).run().lastInsertRowid);
    const uk = createTracker({ name: 'Made-up kettle', url: 'https://www.amazon.co.uk/dp/B0MADEUP01', user_id: userId });
    const us = createTracker({ name: 'Made-up lamp', url: 'https://shop.example/products/lamp', user_id: userId });
    const share = createTracker({ name: 'Made-up toaster', url: 'https://amzn.eu/d/madeup1', user_id: userId });
    getDb().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run('amazon.de/dp/B0MADEUP02', share.id);

    const data = gatherDigestData(userId, Date.UTC(2026, 0, 2, 15, 0));

    expect(data.currencies).toEqual({ [uk.id]: 'GBP', [us.id]: 'USD', [share.id]: 'EUR' });
  });
});
