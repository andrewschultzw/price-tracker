import type { NewReason } from '../alerts/rules.js';
import { randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionToken } from '../auth/sessions.test-support.js';
import { authMiddleware } from '../auth/middleware.js';
import { _resetForTests as resetCrypto, initSettingsCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import {
  addNotification, addPriceRecord, createTracker, getCommunityDealFeed, getLastNotificationForSellerChannel, getNotificationHistory,
  getTrackerUrlsForTracker, refreshTrackerAggregates, setSetting, updateTrackerUrl,
} from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { gatherDigestData } from '../digest/data.js';
import trackerRoutes from './trackers.js';

// Made-up users, stores and products only: this repo is public.
let app: express.Express;
let userId: number;
let cookie: string;
let item: number;
let store: number;

function seedUser(email: string): number {
  return Number(getDb().prepare("INSERT INTO users (email, password_hash, display_name) VALUES (?, 'h', 'Dana')").run(email).lastInsertRowid);
}
const cookieOf = (id: number) => `access_token=${sessionToken({ userId: id, email: 'x@household.example', role: 'user' })}`;
const put = (body: object, who = cookie) => request(app).put(`/api/trackers/${item}`).set('Cookie', who).send(body);
const get = (path = '') => request(app).get(`/api/trackers${path}`).set('Cookie', cookie);
const stored = () => getDb().prepare('SELECT below_usual_pct, any_drop, rule_state FROM trackers WHERE id = ?').get(item);

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/trackers', authMiddleware, trackerRoutes);
  userId = seedUser('dana@household.example');
  cookie = cookieOf(userId);
  item = createTracker({ name: 'Made-up lamp', url: 'https://shop.example/lamp', user_id: userId }).id;
  store = getTrackerUrlsForTracker(item)[0].id;
  for (let d = 20; d >= 1; d--) {
    const row = addPriceRecord(item, 45, 'USD', store, 'json-ld');
    db.prepare("UPDATE price_history SET scraped_at = datetime('now', ?) WHERE id = ?").run(`-${d} days`, row.id);
  }
  updateTrackerUrl(store, { last_price: 45 });
  refreshTrackerAggregates(item);
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('the two newer alert rules in the API', () => {
  it('are off, and are switched on and off', async () => {
    expect((await get(`/${item}`)).body).toMatchObject({ below_usual_pct: null, any_drop: null });
    expect((await get(`/${item}/stats`)).body.alert_rules).toEqual({
      smallest_drop: { amount: 0.25, pct: 1 }, usual_price: 45, below_usual_pct: null, below_usual_at: null, below_usual_state: null, sold_out: null,
    });
    const on = await put({ below_usual_pct: 15, any_drop: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ below_usual_pct: 15, any_drop: 1 });
    expect((await get(`/${item}/stats`)).body.alert_rules).toMatchObject({ below_usual_at: 38.25, below_usual_state: 'above' });
    expect((await put({ below_usual_pct: null, any_drop: false })).body).toMatchObject({ below_usual_pct: null, any_drop: 0 });
    expect(stored()).toEqual({ below_usual_pct: null, any_drop: 0, rule_state: null });
  });

  it("a client that doesn't know them switches nothing off, nor does one that sends an item back as it came", async () => {
    await put({ below_usual_pct: 15, any_drop: true });
    const before = stored();
    expect((await put({ name: 'My lamp', threshold_price: 40, low_alert_mode: 'all' })).status).toBe(200);
    expect(stored()).toEqual(before);
    const { below_usual_pct, any_drop } = (await get(`/${item}`)).body;
    expect((await put({ below_usual_pct, any_drop })).status).toBe(200);
    expect(stored()).toEqual(before);
  });

  it.each([{ below_usual_pct: 12 }, { below_usual_pct: '15' }, { below_usual_pct: 0 }, { any_drop: 2 }, { any_drop: 'yes' }])('refuses %o', async body => {
    expect((await put(body)).status).toBe(400);
    expect(stored()).toEqual({ below_usual_pct: null, any_drop: null, rule_state: null });
  });

  it("nobody else's item", async () => {
    expect((await put({ any_drop: true }, cookieOf(seedUser('sam@household.example')))).status).toBe(404);
    expect(stored()).toMatchObject({ any_drop: null });
  });

  it('says which channels in use leave out the weaker alerts', async () => {
    const limits = async () => (await get(`/${item}/stats`)).body.strength_limits;
    setSetting('ntfy_min_confidence', 'HIGH', userId);
    expect(await limits()).toEqual([]); // not in use
    setSetting('ntfy_url', 'https://ntfy.example/dana', userId);
    setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/fake', userId);
    setSetting('generic_webhook_url', 'https://hook.example/in', userId);
    setSetting('discord_min_confidence', 'LOW', userId);
    setSetting('webhook_min_confidence', 'MEDIUM', userId);
    expect(await limits()).toEqual([{ channel: 'ntfy', level: 'HIGH' }, { channel: 'webhook', level: 'MEDIUM' }]);
  });

  it('no answer carries the stored note', async () => {
    const answers = [await put({ below_usual_pct: 15, any_drop: true }), await get(), await get(`/${item}`), await get(`/${item}/stats`)];
    for (const a of answers) {
      expect(a.status).toBe(200);
      expect(a.text).not.toContain('rule_state');
    }
  });
});

describe('an alert sent only for them', () => {
  const news = [{ rule: 'any_drop' as const, text: 'Dropped from $45.00 to $39.00', comparedWith: 45 }];

  // The same alert twice, as a target's and as a newer rule's: only the first one is counted anywhere.
  it("isn't a target's or a record low's: not in Deals, the weekly summary or their cooldowns", () => {
    setSetting('share_in_deal_feed', 'true', userId);
    getDb().prepare("UPDATE public_product_slugs SET product_title = 'Made-up lamp'").run();
    getDb().prepare('UPDATE trackers SET threshold_price = 40').run();
    const seen = () => {
      const week = gatherDigestData(userId, Date.now());
      return [getCommunityDealFeed(10).length, week.unclaimedWins.length, week.recordLows.length, week.restocks.length,
        getLastNotificationForSellerChannel(item, store, 'ntfy', true) !== undefined];
    };
    addNotification(item, 39, 40, 'ntfy', store, undefined, undefined, 'json-ld', { news, only: true });
    expect(seen()).toEqual([0, 0, 0, 0, false]);
    expect(getLastNotificationForSellerChannel(item, store, 'ntfy')).toBeDefined();
    addNotification(item, 39, 40, 'ntfy', store, 'threshold', undefined, 'json-ld', { news, only: false });
    expect(seen()).toEqual([1, 1, 0, 0, true]);
  });

  it('the weekly summary lists what fell well below usual, once per item, also when the target led', () => {
    const below = (price: number) => ({ rule: 'below_usual' as const, text: 'made up', comparedWith: price + 5 });
    const send = (price: number, only: boolean, of: NewReason = news[0]) =>
      addNotification(item, price, 40, 'ntfy', store, 'threshold', undefined, 'json-ld', { news: [of], only });
    const listed = () => gatherDigestData(userId, Date.now()).belowUsual;
    send(30, true);
    expect(listed()).toEqual([]); // any drop only
    send(38, true, below(38));
    send(36, false, below(36));
    send(37, true, below(37));
    expect(listed()).toEqual([{ tracker_id: item, name: 'Made-up lamp', price: 36, usual: 41, condition: 'new' }]);
    expect(gatherDigestData(seedUser('sam@household.example'), Date.now()).belowUsual).toEqual([]);
    getDb().prepare("UPDATE notifications SET sent_at = datetime('now', '-8 days')").run();
    expect(listed()).toEqual([]);
  });

  it('says why in the history; the others say nothing new', () => {
    addNotification(item, 39, 40, 'ntfy', store, undefined, undefined, 'json-ld', { news, only: true });
    addNotification(item, 38, 40, 'ntfy', store);
    const history = getNotificationHistory(userId);
    expect(history.map(n => [n.price, n.threshold_price, n.reason]).sort()).toEqual([[38, 40, null], [39, 0, 'Dropped from $45.00 to $39.00']]);
    expect(JSON.stringify(history)).not.toContain('newer_rules');
  });
});
