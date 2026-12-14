import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  createTracker,
  addTrackerUrl,
  updateTrackerUrl,
  updateTracker,
  refreshTrackerAggregates,
  getTrackerById,
  getTrackerUrlsForTracker,
  getAllTrackers,
} from './queries.js';

/**
 * Integration tests for refreshTrackerAggregates — the function that
 * recomputes the tracker-level denormalized fields (last_price, status,
 * last_error, last_checked_at, consecutive_failures) from the child
 * tracker_urls rows after every scrape.
 *
 * These rules are easy to mis-remember and would silently show wrong
 * data on the dashboard if broken. An in-memory sqlite fixture gives
 * us real SQL without touching the production database.
 */

function seedTestUser(): number {
  const db = getDb();
  const result = db.prepare(`
    INSERT INTO users (email, password_hash, display_name, role, is_active)
    VALUES ('test@example.com', 'fakehash', 'Test User', 'user', 1)
  `).run();
  return Number(result.lastInsertRowid);
}

describe('refreshTrackerAggregates', () => {
  beforeEach(() => {
    // Each test gets a clean in-memory DB so state from one test can't
    // leak into another. :memory: databases are cheap to create.
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema(); // creates tables and runs every migration
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  describe('last_price aggregation', () => {
    it('uses the min across all sellers with a price', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Multi-seller product',
        url: 'https://amazon.com/dp/A',
        threshold_price: 100,
        user_id: userId,
      });
      // Primary seller at $80 (from createTracker)
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { last_price: 80, status: 'active' });

      // Second seller at $75
      const secondary = addTrackerUrl(tracker.id, 'https://newegg.com/p/B');
      updateTrackerUrl(secondary.id, { last_price: 75, status: 'active' });

      // Third seller at $90
      const tertiary = addTrackerUrl(tracker.id, 'https://bhphotovideo.com/c/C');
      updateTrackerUrl(tertiary.id, { last_price: 90, status: 'active' });

      refreshTrackerAggregates(tracker.id);

      const refreshed = getTrackerById(tracker.id)!;
      expect(refreshed.last_price).toBe(75); // min across sellers
    });

    it('ignores sellers without a price when computing min', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Partial prices',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { last_price: 50, status: 'active' });

      // Add a seller that has never been scraped (last_price null)
      addTrackerUrl(tracker.id, 'https://b.com/2');

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_price).toBe(50);
    });

    it('sets last_price to null when no sellers have a price yet', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Unscraped',
        url: 'https://a.com/1',
        user_id: userId,
      });
      // The primary seller was just created with no scrape data

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_price).toBeNull();
    });
  });

  describe('status aggregation', () => {
    it("sets status='error' only when ALL sellers are errored", () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'All errored',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'error', last_error: 'oops' });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { status: 'error', last_error: 'also oops' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.status).toBe('error');
    });

    it("does NOT set status='error' when only SOME sellers are errored", () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Mixed errors',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'error', last_error: 'only this one' });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { status: 'active', last_price: 42 });

      refreshTrackerAggregates(tracker.id);
      const refreshed = getTrackerById(tracker.id)!;
      expect(refreshed.status).toBe('active');
      // Aggregate last_price still comes from the healthy seller
      expect(refreshed.last_price).toBe(42);
    });

    it("never rolls seller states up to 'paused' (that is the manual pause)", () => {
      // Legacy auto-paused sellers must not make the tracker look manually
      // paused: that kept it out of the scheduler for good (pre-v23 bug).
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'All paused',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'paused' });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { status: 'paused' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.status).toBe('error');
    });

    it("sets status='error' when every seller is dormant", () => {
      const userId = seedTestUser();
      const tracker = createTracker({ name: 'All dormant', url: 'https://a.com/1', user_id: userId });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'dormant', dormant_step: 1 });
      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.status).toBe('error');
    });

    it("dormant + active → status='active' (the live seller's price shows)", () => {
      const userId = seedTestUser();
      const tracker = createTracker({ name: 'Half dormant', url: 'https://a.com/1', user_id: userId });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'dormant', dormant_step: 2 });
      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { status: 'active', last_price: 30 });
      refreshTrackerAggregates(tracker.id);
      const t = getTrackerById(tracker.id)!;
      expect(t.status).toBe('active');
      expect(t.last_price).toBe(30);
    });

    it("keeps a manual pause: seller results never overwrite trackers.status='paused'", () => {
      const userId = seedTestUser();
      const tracker = createTracker({ name: 'Paused by hand', url: 'https://a.com/1', user_id: userId });
      updateTracker(tracker.id, { status: 'paused' });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'active', last_price: 10 });
      refreshTrackerAggregates(tracker.id);
      const t = getTrackerById(tracker.id)!;
      expect(t.status).toBe('paused');
      expect(t.last_price).toBe(10);
    });

    it("keeps 'purchased'", () => {
      const userId = seedTestUser();
      const tracker = createTracker({ name: 'Bought', url: 'https://a.com/1', user_id: userId });
      updateTracker(tracker.id, { status: 'purchased' });
      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.status).toBe('purchased');
    });

    it("mixed paused + active → status='active'", () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Mixed pause',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'paused' });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { status: 'active', last_price: 30 });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.status).toBe('active');
    });

    it("sets status='blocked' only when ALL sellers are blocked", () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'All blocked',
        url: 'https://a.example.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'blocked', last_error: 'WAF blocked' });

      const s2 = addTrackerUrl(tracker.id, 'https://b.example.com/2');
      updateTrackerUrl(s2.id, { status: 'blocked', last_error: 'WAF blocked' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.status).toBe('blocked');
    });

    it("mixed blocked + active → status='active' (the working seller wins)", () => {
      // The user added a Home Depot seller (blocked) plus an Amazon
      // seller (active). The tracker as a whole still has a working
      // price source — hide the blocked one in the badge logic, not by
      // hiding the whole tracker.
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Mixed block',
        url: 'https://a.example.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'blocked', last_error: 'WAF blocked' });

      const s2 = addTrackerUrl(tracker.id, 'https://b.example.com/2');
      updateTrackerUrl(s2.id, { status: 'active', last_price: 42 });

      refreshTrackerAggregates(tracker.id);
      const refreshed = getTrackerById(tracker.id)!;
      expect(refreshed.status).toBe('active');
      // Working seller's price still surfaces.
      expect(refreshed.last_price).toBe(42);
    });

    it("mixed legacy paused + errored → status='error' (no live seller)", () => {
      // Not a realistic state but the function should not crash; with no
      // active seller the tracker is broken.
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Mixed weird',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { status: 'paused' });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { status: 'error', last_error: 'uh' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.status).toBe('error');
    });
  });

  describe('last_error aggregation', () => {
    it('uses the first non-null last_error', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'One errored',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { last_error: 'scrape failed', consecutive_failures: 1 });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { last_price: 42, status: 'active' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_error).toBe('scrape failed');
    });

    it("prefers a failing seller's error over another seller's note, whatever their order", () => {
      const userId = seedTestUser();
      const tracker = createTracker({ name: 'Note first', url: 'https://shop.example/products/a', user_id: userId });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      // The first seller only has a note (a deferral: no failures).
      updateTrackerUrl(primary.id, { last_error: "Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z." });
      const s2 = addTrackerUrl(tracker.id, 'https://b.example/2');
      updateTrackerUrl(s2.id, { last_error: 'Could not extract price', consecutive_failures: 3, status: 'dormant' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_error).toBe('Could not extract price');
    });

    it("prefers a blocked seller's message over another seller's note", () => {
      const userId = seedTestUser();
      const tracker = createTracker({ name: 'Block second', url: 'https://shop.example/products/a', user_id: userId });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { last_error: "Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z." });
      const s2 = addTrackerUrl(tracker.id, 'https://b.example/2');
      updateTrackerUrl(s2.id, { last_error: 'This store blocks automated requests.', status: 'blocked' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_error).toBe('This store blocks automated requests.');
      // And the dashboard query says a seller is blocked, so the card shows it as an error.
      const row = getAllTrackers(userId).find(t => t.id === tracker.id)!;
      expect(row.blocked_seller_count).toBe(1);
    });

    it('a note alone is the tracker message', () => {
      const userId = seedTestUser();
      const tracker = createTracker({ name: 'Just a note', url: 'https://shop.example/products/a', user_id: userId });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      const note = "Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z.";
      updateTrackerUrl(primary.id, { last_error: note });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_error).toBe(note);
    });

    it('sets last_error to null when no sellers have an error', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'No errors',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { last_price: 42, status: 'active' });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_error).toBeNull();
    });
  });

  describe('last_checked_at aggregation', () => {
    it('uses the max across sellers', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Checked at different times',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { last_checked_at: '2026-04-08 10:00:00', last_price: 50 });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { last_checked_at: '2026-04-09 12:00:00', last_price: 55 });

      const s3 = addTrackerUrl(tracker.id, 'https://c.com/3');
      updateTrackerUrl(s3.id, { last_checked_at: '2026-04-08 15:00:00', last_price: 60 });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.last_checked_at).toBe('2026-04-09 12:00:00');
    });
  });

  describe('consecutive_failures aggregation', () => {
    it('uses the max across sellers', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Varying failures',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, { consecutive_failures: 0 });

      const s2 = addTrackerUrl(tracker.id, 'https://b.com/2');
      updateTrackerUrl(s2.id, { consecutive_failures: 5 });

      const s3 = addTrackerUrl(tracker.id, 'https://c.com/3');
      updateTrackerUrl(s3.id, { consecutive_failures: 2 });

      refreshTrackerAggregates(tracker.id);
      expect(getTrackerById(tracker.id)!.consecutive_failures).toBe(5);
    });
  });

  describe('edge cases', () => {
    it('is a no-op when the tracker has no sellers', () => {
      // Can't happen via normal API (createTracker always inserts a
      // primary seller) but defensive — shouldn't crash.
      const userId = seedTestUser();
      const db = getDb();
      const result = db.prepare(`
        INSERT INTO trackers (name, url, user_id, last_price)
        VALUES ('Orphan', 'https://nowhere.com/x', ?, 99)
      `).run(userId);
      const orphanId = Number(result.lastInsertRowid);
      expect(() => refreshTrackerAggregates(orphanId)).not.toThrow();
      // No sellers means nothing to aggregate, so the existing last_price
      // is left alone — the function short-circuits.
      expect(getTrackerById(orphanId)!.last_price).toBe(99);
    });

    it('single-seller tracker: aggregates match that one seller exactly', () => {
      const userId = seedTestUser();
      const tracker = createTracker({
        name: 'Single seller',
        url: 'https://a.com/1',
        user_id: userId,
      });
      const primary = getTrackerUrlsForTracker(tracker.id)[0];
      updateTrackerUrl(primary.id, {
        last_price: 42.5,
        last_checked_at: '2026-04-09 10:00:00',
        last_error: null,
        consecutive_failures: 0,
        status: 'active',
      });

      refreshTrackerAggregates(tracker.id);
      const refreshed = getTrackerById(tracker.id)!;
      expect(refreshed.last_price).toBe(42.5);
      expect(refreshed.last_checked_at).toBe('2026-04-09 10:00:00');
      expect(refreshed.last_error).toBeNull();
      expect(refreshed.consecutive_failures).toBe(0);
      expect(refreshed.status).toBe('active');
    });
  });
});
