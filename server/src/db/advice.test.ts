import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  addProjectTracker, addTrackerUrl, createProject, createTracker, deleteTrackerUrl, generateOrGetWishlistShareToken,
  getBasketMembersForProject, getTrackerStats, refreshTrackerAggregates, searchTrackersByName,
  setTrackerWishlistFlag, updateTracker, updateTrackerUrl,
} from './queries.js';
import { getAdvice } from './advice.js';
import trackersRouter from '../routes/trackers.js';
import wishlistRouter from '../routes/wishlist.js';
import publicWishlistRouter from '../routes/public-wishlist.js';

const DAY_MS = 86_400_000;
let userId: number;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { user: object }).user = { userId, role: 'user' };
    next();
  });
  a.use('/trackers', trackersRouter);
  a.use('/wishlist', wishlistRouter);
  a.use('/public/wishlist', publicWishlistRouter);
  return a;
}

/** A price on each of the last `count` days, today included, from one seller. */
function seedDays(trackerId: number, sellerId: number | null, count: number, at: (daysAgo: number) => number, currency = 'USD') {
  const insert = getDb().prepare(
    'INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, scraped_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (let ago = count - 1; ago >= 0; ago--) {
    insert.run(trackerId, sellerId, at(ago), currency, new Date(Date.now() - ago * DAY_MS).toISOString().slice(0, 19).replace('T', ' '));
  }
}

/** A tracker at `at(0)`, with 90 days of prices from its one seller. */
function seedTracker(at: (daysAgo: number) => number, opts: { name?: string; threshold?: number | null; url?: string } = {}) {
  const t = createTracker({
    name: opts.name ?? 'Made-up kettle', url: opts.url ?? 'https://shop.example/kettle',
    threshold_price: opts.threshold ?? null, user_id: userId,
  });
  const sellerId = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t.id) as { id: number }).id;
  seedDays(t.id, sellerId, 90, at);
  updateTrackerUrl(sellerId, { last_price: at(0), availability: 'in_stock', status: 'active' });
  refreshTrackerAggregates(t.id);
  return { id: t.id, sellerId };
}

const DROP = (ago: number) => (ago < 3 ? 55 : 80);
const advice = (id: number) => getAdvice([id]).get(id);

/** What an older build left behind, written by a model that saw the target. */
function storeOldVerdict(id: number) {
  getDb().prepare(`UPDATE trackers SET ai_verdict_tier = 'BUY', ai_verdict_reason = 'Old: under your $60 target.',
    ai_verdict_reason_key = 'at_all_time_low', ai_verdict_updated_at = 1, ai_summary = 'Old summary.',
    ai_summary_updated_at = 1, ai_signals_json = '{"threshold":60}' WHERE id = ?`).run(id);
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  userId = Number(db.prepare(
    "INSERT INTO users (email, password_hash, display_name) VALUES ('dana@example.com', 'h', 'Dana')",
  ).run().lastInsertRowid);
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('getAdvice: when there is advice to give', () => {
  it('judges the shown price against its own history', () => {
    const { id } = seedTracker(DROP);
    expect(advice(id)).toMatchObject({ tier: 'BUY', reason: '31% below its usual $80.00. Nothing lower in 90 days.' });
  });

  it.each([
    ['out of stock', (id: number, seller: number) => updateTrackerUrl(seller, { availability: 'out_of_stock' })],
    ['paused', (id: number) => updateTracker(id, { status: 'paused' }, userId)],
    ['bought', (id: number) => getDb().prepare("UPDATE trackers SET status = 'purchased' WHERE id = ?").run(id)],
    ['failing once', (id: number, seller: number) => updateTrackerUrl(seller, { consecutive_failures: 1, last_error: 'x' })],
    ['listing gone', (id: number, seller: number) => updateTrackerUrl(seller, { status: 'dormant' })],
    ['blocked', (id: number, seller: number) => updateTrackerUrl(seller, { status: 'blocked' })],
    ['a price held back', (id: number, seller: number) => updateTrackerUrl(seller, { last_source: 'regex-held' })],
    ['waiting for a second look', (id: number, seller: number) =>
      updateTrackerUrl(seller, { pending_confirmation_price: 55, pending_confirmation_at: '2026-12-24 00:00:00' })],
  ])('none when %s', (_state, change) => {
    const { id, sellerId } = seedTracker(DROP);
    change(id, sellerId);
    refreshTrackerAggregates(id);
    expect(advice(id)).toBeNull();
  });

  it('none when the price was last read over a week ago', () => {
    const { id } = seedTracker(DROP);
    const now = Date.now();
    expect(getAdvice([id], now + 7 * DAY_MS).get(id)).not.toBeNull();
    expect(getAdvice([id], now + 9 * DAY_MS).get(id)).toBeNull();
  });

  it("none when the shown price's own seller hasn't been read lately, however fresh another is", () => {
    const { id, sellerId } = seedTracker(() => 60);
    const other = addTrackerUrl(id, 'https://other.example/kettle');
    updateTrackerUrl(other.id, { last_price: 100, availability: 'in_stock' });
    seedDays(id, other.id, 90, () => 100);
    refreshTrackerAggregates(id);
    expect(advice(id)).toMatchObject({ tier: 'HOLD' });
    getDb().prepare("DELETE FROM price_history WHERE tracker_url_id = ? AND scraped_at > datetime('now', '-40 days')").run(sellerId);
    expect(advice(id)).toBeNull();
  });

  it('with several sellers, the one that sets the shown price decides', () => {
    const { id, sellerId } = seedTracker(DROP);
    const other = addTrackerUrl(id, 'https://other.example/kettle');
    updateTrackerUrl(other.id, { last_price: 90, status: 'dormant' });
    refreshTrackerAggregates(id);
    expect(advice(id)).toMatchObject({ tier: 'BUY' });
    updateTrackerUrl(other.id, { status: 'active', availability: 'in_stock' });
    updateTrackerUrl(sellerId, { availability: 'out_of_stock' });
    refreshTrackerAggregates(id);
    expect(advice(id)).toBeNull();
  });
});

describe('getAdvice: the price and its history come from the same readings', () => {
  it('a refurbished price is judged with refurbished prices in the history', () => {
    // New at $250; a refurbished seller at $216 all along. Usual is $216, not a sale.
    const { id } = seedTracker(() => 250);
    const refurb = addTrackerUrl(id, 'https://other.example/refurb', 'refurb');
    updateTrackerUrl(refurb.id, { last_price: 216, availability: 'in_stock' });
    seedDays(id, refurb.id, 90, () => 216);
    refreshTrackerAggregates(id);
    expect(advice(id)).toMatchObject({ tier: 'HOLD', usualPrice: 250 }); // not counted by default
    getDb().prepare('UPDATE trackers SET count_all_conditions = 1 WHERE id = ?').run(id);
    refreshTrackerAggregates(id);
    expect(advice(id)).toMatchObject({ tier: 'HOLD', reason: "It hasn't changed in 90 days.", usualPrice: 216 });
  });

  it("a removed seller's prices no longer count, in the advice or the all-time low", () => {
    const { id } = seedTracker(() => 250);
    const refurb = addTrackerUrl(id, 'https://other.example/refurb', 'refurb');
    seedDays(id, refurb.id, 90, () => 100);
    expect(getTrackerStats(userId)[id].min_price).toBe(250); // not counted by default
    getDb().prepare('UPDATE trackers SET count_all_conditions = 1 WHERE id = ?').run(id);
    expect(getTrackerStats(userId)[id].min_price).toBe(100);
    deleteTrackerUrl(refurb.id, id);
    refreshTrackerAggregates(id);
    expect(advice(id)).toMatchObject({ tier: 'HOLD', usualPrice: 250 });
    expect(getTrackerStats(userId)[id].min_price).toBe(250);
  });

  it('a held reading, which the app itself doubts, counts nowhere', async () => {
    const { id, sellerId } = seedTracker(() => 100);
    getDb().prepare(`INSERT INTO price_history (tracker_id, tracker_url_id, price, source, scraped_at)
      VALUES (?, ?, 9.99, 'regex-held', datetime('now', '-10 days'))`).run(id, sellerId);
    expect(advice(id)).toMatchObject({ tier: 'HOLD', reason: "It hasn't changed in 90 days." });
    expect(getTrackerStats(userId)[id].min_price).toBe(100);
    const { body } = await request(app()).get(`/trackers/${id}/stats`);
    expect(body.windows.all.min).toBe(100);
    expect(body.suggested_threshold).toBeNull();
  });

  it("another currency's prices don't count", () => {
    const { id, sellerId } = seedTracker(DROP);
    seedDays(id, sellerId, 90, () => 10, 'GBP');
    expect(advice(id)).toMatchObject({ tier: 'BUY', usualPrice: 80 });
  });

  it('the stats card agrees: the same usual price, low and target note, refurbished included when it counts', async () => {
    const { id } = seedTracker(() => 250, { threshold: 220 });
    getDb().prepare('UPDATE trackers SET count_all_conditions = 1 WHERE id = ?').run(id);
    const refurb = addTrackerUrl(id, 'https://other.example/refurb', 'refurb');
    updateTrackerUrl(refurb.id, { last_price: 216, availability: 'in_stock' });
    seedDays(id, refurb.id, 90, () => 216);
    refreshTrackerAggregates(id);
    const { body } = await request(app()).get(`/trackers/${id}/stats`);
    expect(body.windows.w90).toMatchObject({ min: 216, median: 216 });
    expect(body.windows.all.min).toBe(getTrackerStats(userId)[id].min_price);
    // $220 is above a price seen daily: never "it may never fire".
    expect(body.threshold_staleness).toBe('stale_high');
    expect(body.days_compared_90d).toEqual({ days: 90, higher: 0, same: 90, lower: 0 });
  });
});

describe('GET /trackers/:id/stats: the target warning', () => {
  const warning = async (at: (ago: number) => number, threshold: number, days = 90) => {
    const { id, sellerId } = seedTracker(at, { threshold });
    if (days < 90) {
      getDb().prepare('DELETE FROM price_history WHERE tracker_url_id = ? AND scraped_at < ?')
        .run(sellerId, new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 19).replace('T', ' '));
    }
    return (await request(app()).get(`/trackers/${id}/stats`)).body.threshold_staleness;
  };

  it('never says "ordinary days" of a target below the usual price the label goes by', async () => {
    // $80 until 35 days ago, $55 since: usual is still $80, and $55 is a good price.
    expect(await warning(ago => (ago < 35 ? 55 : 80), 60)).toBeNull();
    expect(await warning(ago => (ago < 35 ? 55 : 80), 80)).toBe('stale_high');
  });

  it('says nothing about ordinary prices while still gathering them', async () => {
    expect(await warning(() => 45, 50, 6)).toBeNull();
  });
});

describe('GET /trackers/:id/stats: suggested target', () => {
  const suggested = async (at: (ago: number) => number, threshold: number | null = null) => {
    const { id } = seedTracker(at, { threshold });
    return (await request(app()).get(`/trackers/${id}/stats`)).body.suggested_threshold;
  };
  const OLD_SALE = (ago: number) => (ago <= 40 && ago > 25 ? 75 : 100);

  it('suggests a price it has reached before', async () => {
    expect(await suggested(OLD_SALE)).toBe(75);
    expect(await suggested(OLD_SALE, 90)).toBe(75);
  });

  it("never at or above today's price or the user's own target", async () => {
    expect(await suggested(OLD_SALE, 75)).toBeNull();
    expect(await suggested(OLD_SALE, 60)).toBeNull();
    expect(await suggested(() => 45)).toBeNull(); // never moved
    expect(await suggested(DROP, 60)).toBeNull(); // $80 item now $55
    expect(await suggested(ago => 20 + (ago % 9) / 100)).toBeNull(); // cents of noise
  });

  it('never its usual price: raised 40 days ago, usual is still the old one', async () => {
    expect(await suggested(ago => (ago < 40 ? 120 : 90), 95)).toBeNull();
  });

  it('none for an item that is out of stock', async () => {
    const { id, sellerId } = seedTracker(OLD_SALE);
    updateTrackerUrl(sellerId, { availability: 'out_of_stock' });
    const { body } = await request(app()).get(`/trackers/${id}/stats`);
    expect(body).toMatchObject({ suggested_threshold: null, days_compared_90d: null });
  });
});

describe('an old stored verdict never gets out', () => {
  const OLD = /Old|at_all_time_low|\$60/;

  it("the owner's list, page and edits carry today's advice instead", async () => {
    const { id } = seedTracker(() => 45, { threshold: 60 });
    storeOldVerdict(id);
    const list = await request(app()).get('/trackers');
    const page = await request(app()).get(`/trackers/${id}`);
    const edit = await request(app()).put(`/trackers/${id}`).send({ name: 'Renamed kettle' });
    for (const t of [list.body[0], page.body, edit.body]) {
      expect(t).toMatchObject({
        ai_verdict_tier: 'HOLD', ai_verdict_reason: "It hasn't changed in 90 days.",
        ai_verdict_reason_key: 'at_usual', ai_summary: null,
      });
    }
  });

  it('an item with no advice carries none, stored or not', async () => {
    const { id, sellerId } = seedTracker(() => 45);
    storeOldVerdict(id);
    updateTrackerUrl(sellerId, { availability: 'out_of_stock' });
    const { body } = await request(app()).get(`/trackers/${id}`);
    expect(body).toMatchObject({
      ai_verdict_tier: null, ai_verdict_reason: null, ai_verdict_reason_key: null, ai_summary: null,
    });
  });

  it("a summary written with the usual price in view is kept while its price is today's", async () => {
    const { id } = seedTracker(() => 45);
    const summary = async (signals: string) => {
      getDb().prepare("UPDATE trackers SET ai_summary = 'New summary.', ai_signals_json = ? WHERE id = ?").run(signals, id);
      return (await request(app()).get(`/trackers/${id}`)).body.ai_summary;
    };
    expect(await summary('{"usual_price":45,"current_price":45}')).toBe('New summary.');
    expect(await summary('{"usual_price":45,"current_price":40}')).toBeNull();
    expect(await summary('{"usual_price":45.5,"current_price":45}')).toBe('New summary.');
    expect(await summary('{"usual_price":60,"current_price":45}')).toBeNull(); // usual has moved since
    expect(await summary('{"usual_price":null,"current_price":45}')).toBeNull();
    expect(await summary('{"current_price":45}')).toBeNull();
    expect(await summary('not json')).toBeNull();
  });

  it('search, projects and the owner wishlist', async () => {
    const { id } = seedTracker(() => 45);
    storeOldVerdict(id);
    setTrackerWishlistFlag(id, userId, true);
    const project = createProject({ user_id: userId, name: 'Kitchen', target_total: 100 });
    addProjectTracker({ project_id: project, tracker_id: id, per_item_ceiling: null, position: 0 });
    expect(searchTrackersByName(userId, 'kettle')[0].ai_verdict_tier).toBe('HOLD');
    expect(getBasketMembersForProject(project)[0]).toMatchObject({
      ai_verdict_tier: 'HOLD', ai_verdict_reason: "It hasn't changed in 90 days.", ai_verdict_reason_key: 'at_usual',
    });
    expect((await request(app()).get('/wishlist/me')).body.items[0].ai_verdict_reason).toBe("It hasn't changed in 90 days.");
  });

  it('a wishlist guest gets neither the old reason nor anything about the target', async () => {
    const good = seedTracker(DROP, { name: 'Good one', threshold: 60 });
    const gone = seedTracker(() => 45, { name: 'Out of stock one', threshold: 60, url: 'https://shop.example/lamp' });
    updateTrackerUrl(gone.sellerId, { availability: 'out_of_stock' });
    for (const { id } of [good, gone]) {
      storeOldVerdict(id);
      setTrackerWishlistFlag(id, userId, true);
    }
    const res = await request(app()).get(`/public/wishlist/${generateOrGetWishlistShareToken(userId)}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(OLD);
    expect(res.text).not.toMatch(/target|threshold|summary/i);
    expect(res.body.items).toEqual([
      expect.objectContaining({ ai_verdict_tier: 'BUY', ai_verdict_reason: '31% below its usual $80.00. Nothing lower in 90 days.' }),
      expect.objectContaining({ ai_verdict_tier: null, ai_verdict_reason: null }),
    ]);
  });
});
