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
});
