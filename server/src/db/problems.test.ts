import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../scraper/extractor.js', async original => ({ ...(await original<object>()), extractPrice: vi.fn() }));
vi.mock('../scraper/shopify-pool.js', async original => ({ ...(await original<object>()), shopifyBackoffUntil: vi.fn(() => null) }));
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  addTrackerUrl, createTracker, getDueTrackerUrls, getTrackerById, getTrackerUrlById, getTrackerUrlsForTracker,
  refreshTrackerAggregates, updateTracker, updateTrackerUrl,
} from './queries.js';
import { itemProblem, storeProblem } from './problems.js';
import trackersRouter from '../routes/trackers.js';
import { extractPrice } from '../scraper/extractor.js';
import { ScrapeError } from '../scraper/retry.js';
import { ShopifyThrottledError, shopifyBackoffUntil } from '../scraper/shopify-pool.js';

// Whose move a failing store is, and when it is really checked next. Made-up data only.
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const sql = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
let userId: number;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  userId = Number(db.prepare(
    "INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('p@shop.example', 'h', 'P', 'user', 1)",
  ).run().lastInsertRowid);
});
afterEach(() => { vi.unstubAllEnvs(); _setDbForTesting(null); resetCrypto(); });

function seed(store: Parameters<typeof updateTrackerUrl>[1] = {}) {
  const item = createTracker({ name: 'Made-up kettle', url: 'https://shop.example/kettle', user_id: userId });
  const storeId = getTrackerUrlsForTracker(item.id)[0].id;
  updateTrackerUrl(storeId, store);
  refreshTrackerAggregates(item.id);
  return { id: item.id, storeId };
}
const problemOf = (id: number, storeId: number, now?: number) =>
  storeProblem(getTrackerUrlById(storeId)!, getTrackerById(id)!, now);
const failed = (kind: string, more: object = {}) =>
  ({ last_error: 'raw detail', consecutive_failures: 1, failure_kind: kind, last_checked_at: sql(Date.now()), ...more }) as Parameters<typeof updateTrackerUrl>[1];
const dormant = (kind: string, step: number, retryAt = Date.now() + DAY) =>
  failed(kind, { status: 'dormant', consecutive_failures: 3, dormant_step: step, next_retry_at: sql(retryAt) });

describe('whose move it is', () => {
  it.each(['listing_gone', 'no_price', 'captcha', 'blocked', 'not_allowed'])('%s needs its owner once it has stopped being checked as usual', kind => {
    const { id, storeId } = seed(dormant(kind, 1));
    expect(problemOf(id, storeId)).toMatchObject({ kind, needs_you: true, retries: true });
  });

  it.each(['no_price', 'captcha', 'blocked', 'timeout', 'network', 'internal'])('%s asks nothing the first times', kind => {
    const { id, storeId } = seed(failed(kind));
    expect(problemOf(id, storeId)).toMatchObject({ kind, needs_you: false, retries: true });
  });

  it.each(['timeout', 'network', 'internal'])('%s asks only once it is checked weekly', kind => {
    const { id, storeId } = seed(dormant(kind, 2));
    expect(problemOf(id, storeId)!.needs_you).toBe(false);
    updateTrackerUrl(storeId, { dormant_step: 3 });
    expect(problemOf(id, storeId)!.needs_you).toBe(true);
  });

  it('a blocked store is never checked by itself, so no time is promised', () => {
    const { id, storeId } = seed({ status: 'blocked', last_error: 'x', consecutive_failures: 0 });
    expect(problemOf(id, storeId)).toEqual({ kind: 'blocked', needs_you: true, retries: false, next_check_at: null });
  });

  it('nor is one the old version had paused', () => {
    const { id, storeId } = seed(failed('no_price', { status: 'paused' }));
    expect(problemOf(id, storeId)).toMatchObject({ needs_you: true, retries: false, next_check_at: null });
  });

  it('a failure from before kinds were kept is "unknown"', () => {
    const { id, storeId } = seed(dormant('no_price', 1));
    updateTrackerUrl(storeId, { failure_kind: null });
    expect(problemOf(id, storeId)!.kind).toBe('unknown');
  });

  it('nothing is wrong with a healthy store, a put-off check, or one that is out of stock', () => {
    const { id, storeId } = seed();
    expect(problemOf(id, storeId)).toBeNull();
    updateTrackerUrl(storeId, { last_error: "we'll retry after 2026-01-02T15:42:00Z." });
    expect(problemOf(id, storeId)).toBeNull();
    updateTrackerUrl(storeId, { last_error: null, availability: 'out_of_stock' });
    expect(problemOf(id, storeId)).toBeNull();
  });

  it.each(['paused', 'purchased'])('nor with any store of a %s item', status => {
    const { id, storeId } = seed(dormant('listing_gone', 1));
    updateTracker(id, { status });
    expect(problemOf(id, storeId)).toBeNull();
  });
});

describe('when it is checked next', () => {
  // Each case is moved in time so that the promised moment is just past, then
  // still ahead: the scheduler must pick the store up in the first only.
  const HOUR = 60 * MIN;
  const window = (from: number, to: number) => ({ from, to });
  it.each([
    ['the usual interval', {}, null],
    ['a retry in a day', { status: 'dormant', retry: 24 * HOUR }, null],
    ['a doorbuster that is on', {}, window(-2 * HOUR, 48 * HOUR)],
    ['a doorbuster that starts first', {}, window(2 * HOUR, 48 * HOUR)],
    ['a doorbuster that starts later', {}, window(40 * HOUR, 48 * HOUR)],
    ['a doorbuster that is over', {}, window(-5 * HOUR, -2 * HOUR)],
    ['a doorbuster that ends before its next turn', {}, window(-5 * HOUR, 5 * MIN)],
  ] as const)('%s: as the scheduler does it', (_name, state, doorbuster) => {
    const { id, storeId } = seed(failed('network'));
    getDb().prepare('UPDATE trackers SET check_interval_minutes = 360, jitter_minutes = 7 WHERE id = ?').run(id);
    // The whole situation, as it was `base` (the last check).
    const place = (base: number) => {
      updateTrackerUrl(storeId, {
        last_checked_at: sql(base),
        ...('status' in state ? { status: state.status, dormant_step: 1, next_retry_at: sql(base + state.retry) } : {}),
      });
      if (doorbuster) {
        updateTracker(id, {
          doorbuster_start_at: new Date(base + doorbuster.from).toISOString(),
          doorbuster_end_at: new Date(base + doorbuster.to).toISOString(),
          doorbuster_interval_minutes: 15,
        });
      }
    };
    const base = Math.floor(Date.now() / 1000) * 1000;
    place(base);
    const wait = Date.parse(problemOf(id, storeId, base)!.next_check_at!) - base;
    expect(wait).toBeGreaterThan(0);
    const due = () => getDueTrackerUrls().some(s => s.id === storeId);
    place(base - wait - 5_000);
    expect(due()).toBe(true);
    place(base - wait + 60_000);
    expect(due()).toBe(false);
  });

  it('an overdue store is due now, never in the past', () => {
    const { id, storeId } = seed(failed('network', { last_checked_at: sql(Date.now() - 30 * DAY) }));
    const now = Date.now();
    expect(problemOf(id, storeId, now)!.next_check_at).toBe(new Date(now).toISOString());
  });

  it('a Shopify store waits for the pool when that is later', () => {
    const { id, storeId } = seed(failed('network', { last_checked_at: sql(Date.now() - 30 * DAY) }));
    const until = Date.now() + 40 * MIN;
    vi.mocked(shopifyBackoffUntil).mockReturnValue(until);
    // The seeded address is no product page the pool would read.
    expect(problemOf(id, storeId)!.next_check_at).not.toBe(new Date(until).toISOString());
    getDb().prepare("UPDATE tracker_urls SET url = 'https://shop.example/products/kettle' WHERE id = ?").run(storeId);
    expect(problemOf(id, storeId)!.next_check_at).toBe(new Date(until).toISOString());
    vi.mocked(shopifyBackoffUntil).mockReturnValue(null);
  });

  it('the patient browser picks its own time, so none is promised', () => {
    const { id, storeId } = seed({ ...failed('no_price'), fetch_via: 'browser_box' });
    expect(problemOf(id, storeId)).toMatchObject({ retries: true, next_check_at: null });
  });
});

describe('an item with several stores', () => {
  const both = (a: Parameters<typeof updateTrackerUrl>[1], b: Parameters<typeof updateTrackerUrl>[1], condition: 'new' | 'refurb' = 'new') => {
    const { id, storeId } = seed(a);
    const other = addTrackerUrl(id, 'https://other.example/kettle', condition);
    updateTrackerUrl(other.id, b);
    refreshTrackerAggregates(id);
    return { id, storeId, other: other.id };
  };
  const of = (id: number) => itemProblem(getTrackerById(id)!, getTrackerUrlsForTracker(id));

  it('is fine while one that counts works, and says how many need a look', () => {
    const { id } = both(dormant('listing_gone', 1), {});
    expect(of(id)).toEqual({ problem: null, stores_needing_you: 1 });
  });

  it('a store whose price does not count does not make it work', () => {
    const { id } = both(dormant('listing_gone', 1), {}, 'refurb');
    expect(of(id).problem).toMatchObject({ kind: 'listing_gone' });
  });

  it('an item with no store that counts goes by all of them', () => {
    const { id } = seed(dormant('listing_gone', 1));
    getDb().prepare("UPDATE tracker_urls SET condition = 'refurb' WHERE tracker_id = ?").run(id);
    expect(of(id).problem).toMatchObject({ kind: 'listing_gone' });
  });

  it('counts a store that needs a look even when its price does not count', () => {
    const { id } = both({}, dormant('listing_gone', 1), 'refurb');
    expect(of(id)).toEqual({ problem: null, stores_needing_you: 1 });
  });

  it('one never retried, one that is: the known time is kept', () => {
    const { id } = both({ status: 'blocked', last_error: 'x' }, dormant('no_price', 1));
    expect(of(id).problem).toMatchObject({ kind: 'blocked', retries: true, next_check_at: expect.any(String) });
  });

  it('with none working: the one that needs its owner, and the earliest check', () => {
    const { id } = both(dormant('timeout', 1, Date.now() + DAY), dormant('no_price', 1, Date.now() + 3 * DAY));
    const { problem, stores_needing_you } = of(id);
    expect(problem).toMatchObject({ kind: 'no_price', needs_you: true });
    expect(Date.parse(problem!.next_check_at!)).toBeLessThan(Date.now() + 2 * DAY);
    expect(stores_needing_you).toBe(1);
  });
});

describe('what the pages get', () => {
  const app = () => {
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      (req as unknown as { user: object }).user = { userId, role: 'user' };
      next();
    });
    a.use('/trackers', trackersRouter);
    return a;
  };

  it('the list, the item and its stores all say it', async () => {
    const { id } = seed(dormant('listing_gone', 1));
    seed();
    const server = app();
    const list = (await request(server).get('/trackers')).body as Array<{ id: number; problem: object | null; stores_needing_you: number }>;
    expect(list.find(t => t.id === id)).toMatchObject({ problem: { kind: 'listing_gone', needs_you: true }, stores_needing_you: 1 });
    expect(list.find(t => t.id !== id)).toMatchObject({ problem: null, stores_needing_you: 0 });
    expect((await request(server).get(`/trackers/${id}`)).body.problem.kind).toBe('listing_gone');
    expect((await request(server).get(`/trackers/${id}/urls`)).body[0].problem.kind).toBe('listing_gone');
  });

  it('a blocked item, which has no failures counted, is in the list too', async () => {
    const { id } = seed({ status: 'blocked', last_error: 'x', consecutive_failures: 0 });
    const list = (await request(app()).get('/trackers')).body as Array<{ id: number; problem: object | null }>;
    expect(list.find(t => t.id === id)!.problem).toMatchObject({ kind: 'blocked' });
  });

  it('a check by hand says which stores were really read', async () => {
    const { id, storeId } = seed(failed('network', { last_checked_at: '2026-01-02 14:00:00' }));
    getDb().prepare("UPDATE tracker_urls SET url = 'https://shop.example/products/kettle' WHERE id = ?").run(storeId);
    const server = app();
    vi.mocked(shopifyBackoffUntil).mockReturnValue(Date.now() + 40 * MIN);
    vi.mocked(extractPrice).mockRejectedValueOnce(new ShopifyThrottledError(Date.now() + 40 * MIN));
    expect((await request(server).post(`/trackers/${id}/check`)).body.store_checks).toEqual({ [storeId]: 'put_off' });
    vi.mocked(shopifyBackoffUntil).mockReturnValue(null);
    vi.mocked(extractPrice).mockRejectedValueOnce(new ScrapeError('HTTP 404 from u', false, 404, false, 'listing_gone'));
    const read = (await request(server).post(`/trackers/${id}/check`)).body;
    expect(read).toMatchObject({ store_checks: { [storeId]: 'read' }, problem: { kind: 'listing_gone' } });
  });

  it('a check by hand says how it went at each store, and nothing where that is not known', async () => {
    const { id, storeId: plain } = seed();
    const shopify = addTrackerUrl(id, 'https://shop2.example/products/kettle').id;
    const box = addTrackerUrl(id, 'https://shop3.example/kettle').id;
    getDb().prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(userId);
    vi.stubEnv('BROWSER_BOX_ENABLED', 'true');
    vi.stubEnv('BROWSER_BOX_TOKEN_SHA256', 'a'.repeat(64));
    vi.stubEnv('BROWSER_BOX_HOSTS', 'shop3.example');
    const unread = addTrackerUrl(id, 'https://shop4.example/kettle').id;
    const throttled = new ShopifyThrottledError(Date.now() + 40 * MIN);
    let added = 0;
    vi.mocked(extractPrice).mockImplementation(async url => {
      if (url.includes('shop2') || url.includes('shop4')) throw throttled;
      // A store added while the check runs, and read by something else.
      added = addTrackerUrl(id, 'https://shop5.example/kettle').id;
      updateTrackerUrl(added, { last_checked_at: sql(Date.now()) });
      throw new ScrapeError('HTTP 404 from u', false, 404, false, 'listing_gone');
    });
    const server = app();
    const check = async () => (await request(server).post(`/trackers/${id}/check`)).body.store_checks;
    vi.mocked(shopifyBackoffUntil).mockReturnValue(Date.now() + 40 * MIN);
    // shop4 isn't a Shopify store, so its limit says nothing about it.
    expect(await check()).toEqual({ [plain]: 'read', [shopify]: 'put_off', [box]: 'asked' });
    expect(added).toBeGreaterThan(unread);
    // And with no limit on, nor does it for the Shopify store.
    vi.mocked(shopifyBackoffUntil).mockReturnValue(null);
    vi.mocked(extractPrice).mockReset().mockRejectedValue(throttled);
    expect((await check())[shopify]).toBeUndefined();
    vi.mocked(extractPrice).mockReset();
  });

  it('"Stop tracking" ends it, and resuming brings it back', async () => {
    const { id } = seed(dormant('listing_gone', 1));
    const server = app();
    expect((await request(server).put(`/trackers/${id}`).send({ status: 'paused' })).body.problem).toBeNull();
    expect((await request(server).put(`/trackers/${id}`).send({ status: 'active' })).body.problem.kind).toBe('listing_gone');
  });
});
