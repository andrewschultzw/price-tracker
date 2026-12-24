import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker } from '../db/queries.js';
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

  it('an email has no viewer time zone, so a stored instant reads as UTC', () => {
    const userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active)
       VALUES ('d@example.com', 'h', 'D', 'user', 1)`,
    ).run().lastInsertRowid);
    const tracker = createTracker({ name: 'Log splitter', url: 'https://shop.example/products/acme', user_id: userId });
    getDb().prepare(`UPDATE trackers SET status = 'error', last_error = ? WHERE id = ?`)
      .run("Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z.", tracker.id);

    const data = gatherDigestData(userId, Date.UTC(2026, 0, 2, 15, 0));

    expect(data.attention[0].detail).toBe("Shopify is limiting our checks right now; we'll retry after 15:42 UTC.");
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
