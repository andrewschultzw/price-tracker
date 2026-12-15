import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';

vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn(),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, getTrackerUrlById, setSetting } from '../db/queries.js';
import { enqueueSellerCheck } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { ADMIN_POLICY, EgressBlockedError, PUBLIC_ONLY } from '../net/egress.js';

/**
 * Scheduled checks and the alerts they send run with the tracker owner's
 * egress policy: a user's store page and webhooks must be public, the
 * admin's may be on the LAN. Failures store a plain last_error.
 */

let lan: http.Server;
let lanPort = 0;
let lanHits = 0;
beforeAll(async () => {
  lan = http.createServer((req, res) => {
    lanHits++;
    req.resume();
    res.end('{}');
  });
  await new Promise<void>(r => lan.listen(0, '127.0.0.1', () => r()));
  lanPort = (lan.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(r => lan.close(() => r())));

function seedSeller(role: 'user' | 'admin', failuresSoFar = 0): { userId: number; sellerId: number } {
  const userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Q', ?, 1)`,
  ).run(`${role}@example.com`, role).lastInsertRowid);
  const tracker = createTracker({ name: 'Item', url: 'https://203.0.114.10/item', user_id: userId });
  const seller = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number };
  getDb().prepare('UPDATE tracker_urls SET consecutive_failures = ? WHERE id = ?').run(failuresSoFar, seller.id);
  return { userId, sellerId: seller.id };
}

describe("scheduled checks use the owner's egress policy", () => {
  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    vi.clearAllMocks();
    lanHits = 0;
  });
  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it("scrapes a user's seller public-only and the admin's with the LAN allowed", async () => {
    vi.mocked(extractPrice).mockResolvedValue({
      price: 10, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://203.0.114.10/item', title: null,
    });
    const u = seedSeller('user');
    await enqueueSellerCheck(u.sellerId, true);
    expect(vi.mocked(extractPrice).mock.calls[0][2]).toMatchObject({ policy: PUBLIC_ONLY });

    const a = seedSeller('admin');
    await enqueueSellerCheck(a.sellerId, true);
    expect(vi.mocked(extractPrice).mock.calls[1][2]).toMatchObject({ policy: ADMIN_POLICY });
  });

  it('a refused address is stored as not_allowed, with only the generic message', async () => {
    vi.mocked(extractPrice).mockRejectedValue(new EgressBlockedError('10.0.0.8', '10.0.0.8', 'private'));
    const { sellerId } = seedSeller('user');
    await enqueueSellerCheck(sellerId, true);
    const s = getTrackerUrlById(sellerId)!;
    expect(s.failure_kind).toBe('not_allowed');
    expect(s.last_error).toBe("That address isn't allowed.");
  });

  it('an internal error is stored as internal, generic, not as a network problem', async () => {
    vi.mocked(extractPrice).mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'price')"));
    const { sellerId } = seedSeller('user');
    await enqueueSellerCheck(sellerId, true);
    const s = getTrackerUrlById(sellerId)!;
    expect(s.failure_kind).toBe('internal');
    expect(s.last_error).toBe('Something went wrong checking this page. Try again later.');
  });

  it("a user's error alert to a LAN webhook is refused; the admin's is sent", async () => {
    vi.mocked(extractPrice).mockRejectedValue(new Error('Could not extract price from u'));
    const hook = `http://127.0.0.1:${lanPort}/hook`;

    // One failure short of the limit: this check sends the "went dormant" alert.
    const u = seedSeller('user', 2);
    setSetting('generic_webhook_url', hook, u.userId);
    await enqueueSellerCheck(u.sellerId);
    expect(getTrackerUrlById(u.sellerId)!.status).toBe('dormant');
    expect(lanHits).toBe(0);

    const a = seedSeller('admin', 2);
    setSetting('generic_webhook_url', hook, a.userId);
    await enqueueSellerCheck(a.sellerId);
    expect(getTrackerUrlById(a.sellerId)!.status).toBe('dormant');
    expect(lanHits).toBe(1);
  });
});
