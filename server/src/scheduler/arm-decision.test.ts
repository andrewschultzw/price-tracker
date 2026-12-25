import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { getTrackerById } from '../db/queries.js';
import { maybeArmPurchase } from './cron.js';
import { getOpenIntentForTracker, createIntent, approveIntent, recordPurchase, resolveIntentNotCompleted } from '../db/purchase-intents.js';

let trackerId: number;
let sellerId: number;

function seed(opts: { buy_armed: number; url: string }) {
  const db = getDb();
  db.prepare(`INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('t@x.com','h','T','user',1)`).run();
  trackerId = Number(db.prepare(
    `INSERT INTO trackers (name, url, user_id, threshold_price, check_interval_minutes, jitter_minutes, buy_armed, buy_quantity, normalized_url)
     VALUES ('T', ?, 1, 100, 60, 0, ?, 1, ?)`,
  ).run(opts.url, opts.buy_armed, opts.url).lastInsertRowid);
  sellerId = Number(db.prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position, status) VALUES (?, ?, 0, 'active')`,
  ).run(trackerId, opts.url).lastInsertRowid);
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
});

const noChannels = {} as never; // all channels off → no network calls
const sellerRow = () => getDb().prepare('SELECT * FROM tracker_urls WHERE id = ?').get(sellerId) as never;

describe('maybeArmPurchase', () => {
  it('arms an Amazon tracker with an ASIN and creates exactly one intent', async () => {
    seed({ buy_armed: 1, url: 'https://www.amazon.com/dp/B07XYZ1234' });
    const armed = await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels);
    expect(armed).toBe(true);
    const intent = getOpenIntentForTracker(trackerId);
    expect(intent?.asin).toBe('B07XYZ1234');
    expect(intent?.price_at_arm).toBe(79.99);
  });

  it.each(['refurb', 'open_box', 'warehouse'])('does not arm a store marked %s, even when every condition counts', async condition => {
    seed({ buy_armed: 1, url: 'https://www.amazon.com/dp/B07XYZ1234' });
    getDb().prepare('UPDATE trackers SET count_all_conditions = 1').run();
    getDb().prepare('UPDATE tracker_urls SET condition = ?').run(condition);
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(false);
    expect(getOpenIntentForTracker(trackerId)).toBeFalsy();
  });

  it('does not arm an unarmed tracker', async () => {
    seed({ buy_armed: 0, url: 'https://www.amazon.com/dp/B07XYZ1234' });
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(false);
  });

  it('arms an item whose last checks failed', async () => {
    seed({ buy_armed: 1, url: 'https://www.amazon.com/dp/B07XYZ1234' });
    getDb().prepare("UPDATE trackers SET status = 'error'").run();
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(true);
  });

  it('does not arm an item bought while its page was being read', async () => {
    seed({ buy_armed: 1, url: 'https://www.amazon.com/dp/B07XYZ1234' });
    recordPurchase(trackerId, { purchase_price: 90 }, { keep_watching: false });
    expect(getTrackerById(trackerId)!.buy_armed).toBe(1);
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(false);
    expect(getOpenIntentForTracker(trackerId)).toBeFalsy();
  });

  it('does not arm a non-Amazon seller', async () => {
    seed({ buy_armed: 1, url: 'https://www.newegg.com/p/N82E16819' });
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(false);
  });

  it.each([
    'https://www.amazon.co.uk/dp/B07XYZ1234',
    'https://www.amazon.de/dp/B07XYZ1234',
    'https://www.amazon.ca/dp/B07XYZ1234',
    'https://www.amazon.in/dp/B07XYZ1234',
  ])("does not arm a seller on a regional Amazon store (%s): its price isn't in the limit's dollars", async (url) => {
    seed({ buy_armed: 1, url });
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(false);
    expect(getOpenIntentForTracker(trackerId)).toBeUndefined();
  });

  it('arms a seller on an amazon.com host other than www (smile.)', async () => {
    seed({ buy_armed: 1, url: 'https://smile.amazon.com/dp/B07XYZ1234' });
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(true);
  });

  it('does not arm twice when an open intent exists', async () => {
    seed({ buy_armed: 1, url: 'https://www.amazon.com/dp/B07XYZ1234' });
    createIntent({ tracker_id: trackerId, tracker_url_id: sellerId, asin: 'B07XYZ1234', price_at_arm: 80, threshold_at_arm: 100, quantity: 1, expires_at: '2999-01-01 00:00:00' });
    expect(await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels)).toBe(false);
  });

  it('does not re-arm within the cooldown window after a terminal intent', async () => {
    seed({ buy_armed: 1, url: 'https://www.amazon.com/dp/B07XYZ1234' });
    const intent = createIntent({ tracker_id: trackerId, tracker_url_id: sellerId, asin: 'B07XYZ1234', price_at_arm: 80, threshold_at_arm: 100, quantity: 1, expires_at: '2999-01-01 00:00:00' });
    // approve then mark not-completed → resolved_at = now → cooldown active
    approveIntent(intent.id);
    resolveIntentNotCompleted(intent.id);
    const armed = await maybeArmPurchase(trackerId, 79.99, sellerRow(), noChannels);
    expect(armed).toBe(false);
    expect(getOpenIntentForTracker(trackerId)).toBeUndefined();
  });
});
