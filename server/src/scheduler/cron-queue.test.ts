import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn(),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, getTrackerUrlById } from '../db/queries.js';
import { tick, checkTracker, enqueueSellerCheck, _inFlightSellerIds } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import type { ScrapeOutcome } from '../scraper/extractor.js';

/**
 * The auto-pause death spiral: tick() runs every minute and last_checked_at
 * only moves when a check ENDS, so a slow page used to be queued again on
 * every tick while its first check was still running, failing 2-3 times in
 * a row and hitting the failure limit within minutes. These tests hold a
 * check open and prove nothing queues it a second time.
 */

interface Deferred {
  promise: Promise<ScrapeOutcome>;
  resolve: (v: ScrapeOutcome) => void;
}
function deferred(): Deferred {
  let resolve!: (v: ScrapeOutcome) => void;
  const promise = new Promise<ScrapeOutcome>(r => { resolve = r; });
  return { promise, resolve };
}

const PRICED: ScrapeOutcome = {
  price: 42, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://example.com/item', title: null,
};

function seedSeller(): { trackerId: number; sellerId: number } {
  const userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES ('q@example.com', 'h', 'Q', 'user', 1)`,
  ).run().lastInsertRowid);
  const tracker = createTracker({ name: 'Slow', url: 'https://example.com/item', user_id: userId });
  const seller = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number };
  return { trackerId: tracker.id, sellerId: seller.id };
}

/** Let queued microtasks and p-queue's scheduling run. */
const flush = (): Promise<void> => new Promise(r => setTimeout(r, 0));

describe('scheduler queue: a seller is never queued twice', () => {
  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    vi.clearAllMocks();
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it('repeated ticks while a check is running do not queue the seller again', async () => {
    const { sellerId } = seedSeller();
    const slow = deferred();
    vi.mocked(extractPrice).mockReturnValue(slow.promise);

    tick();
    await flush();
    expect(_inFlightSellerIds()).toContain(sellerId);

    // Three more minutes go by with the page still loading.
    tick();
    tick();
    tick();
    await flush();
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);

    slow.resolve(PRICED);
    await vi.waitFor(() => expect(_inFlightSellerIds()).not.toContain(sellerId));
    expect(getTrackerUrlById(sellerId)!.last_price).toBe(42);
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);
  });

  it('Check Now during a tick-started check joins it instead of running a second scrape', async () => {
    const { trackerId, sellerId } = seedSeller();
    const slow = deferred();
    vi.mocked(extractPrice).mockReturnValue(slow.promise);

    tick();
    await flush();
    let checkNowDone = false;
    const checkNow = checkTracker(trackerId).then(() => { checkNowDone = true; });
    await flush();
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);
    expect(checkNowDone).toBe(false); // it waits for the running check

    slow.resolve(PRICED);
    await checkNow;
    expect(checkNowDone).toBe(true);
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);
    expect(_inFlightSellerIds()).not.toContain(sellerId);
  });

  it('a tick during a running Check Now does not queue the seller again', async () => {
    const { trackerId } = seedSeller();
    const slow = deferred();
    vi.mocked(extractPrice).mockReturnValue(slow.promise);

    const checkNow = checkTracker(trackerId);
    await flush();
    tick();
    tick();
    await flush();
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);

    slow.resolve(PRICED);
    await checkNow;
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);
  });

  it('the seller can be checked again once its check has finished, even if it failed', async () => {
    const { sellerId } = seedSeller();
    vi.mocked(extractPrice).mockRejectedValueOnce(new Error('Could not extract price from x'));
    await enqueueSellerCheck(sellerId);
    expect(_inFlightSellerIds()).not.toContain(sellerId);

    vi.mocked(extractPrice).mockResolvedValueOnce(PRICED);
    await enqueueSellerCheck(sellerId, true);
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(2);
    expect(getTrackerUrlById(sellerId)!.consecutive_failures).toBe(0);
  });

  it('records the extraction strategy as the price source (ai_fallback stays visible)', async () => {
    const { sellerId } = seedSeller();
    // A deterministic read first: an AI read is stored only once the seller
    // has one (the AI gate, cron-ai-fallback-gate.test.ts).
    vi.mocked(extractPrice).mockResolvedValueOnce(PRICED);
    await enqueueSellerCheck(sellerId);
    vi.mocked(extractPrice).mockResolvedValueOnce({ ...PRICED, strategy: 'ai_fallback' });
    await enqueueSellerCheck(sellerId, true);
    const rows = getDb().prepare('SELECT source FROM price_history WHERE tracker_url_id = ? ORDER BY id')
      .all(sellerId) as { source: string }[];
    expect(rows.map(r => r.source)).toEqual(['json-ld', 'ai_fallback']);
    // The scheduler passes the seller id so the extractor can cap AI calls per seller.
    // ...and the owner's egress policy (a non-admin here: public addresses only).
    expect(vi.mocked(extractPrice)).toHaveBeenCalledWith(
      'https://example.com/item', null, { sellerId, condition: 'new', policy: { allowPrivate: false } },
    );
  });

  it('a check that throws past the scrape error path is removed from the in-flight set', async () => {
    const { sellerId } = seedSeller();
    // getTrackerUrlById throwing simulates an unexpected DB error: it escapes
    // checkTrackerUrl, so the caller's promise rejects. The id must still be
    // released, or the seller would never be checked again.
    const queries = await import('../db/queries.js');
    const spy = vi.spyOn(queries, 'getTrackerUrlById').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    await expect(enqueueSellerCheck(sellerId)).rejects.toThrow('disk I/O error');
    expect(_inFlightSellerIds()).not.toContain(sellerId);
    spy.mockRestore();
  });
});
