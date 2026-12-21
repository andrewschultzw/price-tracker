import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// A tracker whose owner is paused for inactivity (v46) or deactivated by an
// admin isn't checked: not by the minute tick, nor by any other way a check
// starts. Made-up users and stores only: this repo is public.

vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, getDueTrackerUrls, getTrackerUrlById, ownerCheckHold } from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { logger } from '../logger.js';

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name) VALUES (?, 'h', 'U')`,
  ).run(email).lastInsertRowid);
}

function seedSeller(userId: number | null, url: string): number {
  const tracker = createTracker({ name: 'Widget', url, user_id: userId as number });
  return (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number }).id;
}

const PAUSE = `paused_at = '2026-12-01 03:00:00', paused_reason = 'inactive'`;
const setUser = (id: number, sql: string) => getDb().prepare(`UPDATE users SET ${sql} WHERE id = ?`).run(id);

let ok: number, paused: number, off: number, offAndPaused: number;
let okSeller: number, pausedSeller: number, offSeller: number, bothSeller: number, orphanSeller: number;

beforeEach(() => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  vi.clearAllMocks();
  ok = seedUser('ok@example.test');
  paused = seedUser('paused@example.test');
  off = seedUser('off@example.test');
  offAndPaused = seedUser('both@example.test');
  okSeller = seedSeller(ok, 'https://store.example/p/1');
  pausedSeller = seedSeller(paused, 'https://store.example/p/2');
  offSeller = seedSeller(off, 'https://store.example/p/3');
  bothSeller = seedSeller(offAndPaused, 'https://store.example/p/4');
  orphanSeller = seedSeller(ok, 'https://store.example/p/5');
  getDb().prepare('UPDATE trackers SET user_id = NULL WHERE id = (SELECT tracker_id FROM tracker_urls WHERE id = ?)').run(orphanSeller);
  setUser(paused, PAUSE);
  setUser(off, 'is_active = 0');
  setUser(offAndPaused, `is_active = 0, ${PAUSE}`);
});

afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});

describe('the due query', () => {
  it("skips paused and deactivated owners' sellers; others, and trackers with no owner, stay due", () => {
    expect(getDueTrackerUrls().map(s => s.id).sort((a, b) => a - b)).toEqual([okSeller, orphanSeller]);
  });

  it("an unpaused owner's sellers are due again", () => {
    setUser(paused, 'paused_at = NULL, paused_reason = NULL');
    setUser(off, 'is_active = 1');
    expect(getDueTrackerUrls().map(s => s.id)).toEqual(expect.arrayContaining([okSeller, pausedSeller, offSeller]));
    expect(getDueTrackerUrls().map(s => s.id)).not.toContain(bothSeller);
  });
});

describe('ownerCheckHold', () => {
  it('says why, with deactivation first', () => {
    expect(ownerCheckHold(ok)).toBeNull();
    expect(ownerCheckHold(null)).toBeNull();
    expect(ownerCheckHold(9999)).toBeNull();
    expect(ownerCheckHold(paused)).toBe('paused');
    expect(ownerCheckHold(off)).toBe('deactivated');
    expect(ownerCheckHold(offAndPaused)).toBe('deactivated');
  });
});

describe('checkTrackerUrl', () => {
  it("doesn't load the page for a held owner, and logs why with ids only", async () => {
    const info = vi.spyOn(logger, 'info');
    for (const [seller, user, hold] of [[pausedSeller, paused, 'paused'], [offSeller, off, 'deactivated']] as const) {
      const before = getTrackerUrlById(seller)!;
      await checkTrackerUrl(seller, true);
      expect(getTrackerUrlById(seller)).toEqual(before);
      const trackerId = before.tracker_id;
      expect(info).toHaveBeenCalledWith({ trackerId, trackerUrlId: seller, userId: user, hold }, 'check_skipped_owner_held');
    }
    expect(extractPrice).not.toHaveBeenCalled();
  });

  it('still loads the page for an owner who is neither', async () => {
    vi.mocked(extractPrice).mockResolvedValue({ price: 12.34, strategy: 'json-ld' } as never);
    await checkTrackerUrl(okSeller, true);
    expect(extractPrice).toHaveBeenCalledTimes(1);
  });
});
