import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
  sendDiscordBasketAlert: vi.fn().mockResolvedValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  addPriceRecord, addProjectTracker, addTrackerUrl, createProject, createTracker, getProjectById, getTrackerById,
  getTrackerUrlById, refreshTrackerAggregates, removeProjectTracker, setSetting, updateProject, updateTracker, updateTrackerUrl, type TrackerUrlCondition,
} from '../db/queries.js';
import { relabelStore, removeStore, setCountAllConditions } from '../db/condition-changes.js';
import { extractPrice } from '../scraper/extractor.js';
import { sendDiscordBasketAlert, sendDiscordPriceAlert } from '../notifications/discord.js';
import { checkTrackerUrl, quietAfter } from './cron.js';

let userId: number;
const PRICES = new Map<string, number | 'sold out'>();

/** An item with 60 days of steady prices at each of its stores, in stock. */
function item(stores: Array<[TrackerUrlCondition, number | null]>, target: number | null = null) {
  const url = (i: number) => `https://shop${i}.example/lamp-${getDb().prepare('SELECT COUNT(*) AS c FROM trackers').pluck().get()}`;
  const first = url(0);
  const t = createTracker({ name: 'Lamp', url: first, threshold_price: target, user_id: userId, condition: stores[0][0] });
  const ids = [getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').pluck().get(t.id) as number];
  stores.slice(1).forEach(([c], i) => ids.push(addTrackerUrl(t.id, first.replace('shop0', `shop${i + 1}`), c).id));
  stores.forEach(([, price], i) => {
    if (price === null) return; // not read yet
    for (let d = 60; d >= 1; d--) {
      const id = Number(addPriceRecord(t.id, price, 'USD', ids[i], 'json-ld', '')?.id);
      getDb().prepare(`UPDATE price_history SET scraped_at = datetime('now', ?) WHERE id = ?`).run(`-${d} days`, id);
    }
    updateTrackerUrl(ids[i], { last_price: price, availability: 'in_stock' });
    PRICES.set(getTrackerUrlById(ids[i])!.url, price);
  });
  refreshTrackerAggregates(t.id);
  return { id: t.id, stores: ids };
}
const now = (store: number, price: number | 'sold out') => PRICES.set(getTrackerUrlById(store)!.url, price);
const check = async (...stores: number[]) => {
  for (const s of stores) await checkTrackerUrl(s);
  await new Promise(r => setTimeout(r, 20)); // projects are looked at in the background
};
const alerts = () => vi.mocked(sendDiscordPriceAlert).mock.calls.map(c => c[1]);
const projectAlerts = () => vi.mocked(sendDiscordBasketAlert).mock.calls.map(c => c[1].total);
const price = (id: number) => getTrackerById(id)!.last_price;

beforeEach(() => {
  vi.clearAllMocks();
  PRICES.clear();
  vi.mocked(extractPrice).mockImplementation(async url => {
    const p = PRICES.get(url)!;
    return (p === 'sold out' ? { outOfStock: true, finalUrl: url } : { price: p, currency: 'USD', strategy: 'json-ld', finalUrl: url }) as never;
  });
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('dana@household.example', 'h', 'Dana', 'user', 1)`,
  ).run().lastInsertRowid);
  setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/fake', userId);
  setSetting('discord_cooldown_hours', '0', userId);
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('a refurbished store on an item that counts only new', () => {
  it('sends nothing: not for the target, a record low, or back in stock; its price is still recorded', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 230]], 220);
    now(refurb, 150);
    await check(refurb);
    now(refurb, 'sold out');
    await check(refurb);
    now(refurb, 140);
    await check(refurb);
    expect(alerts()).toEqual([]);
    expect(price(id)).toBe(249);
    expect(getTrackerUrlById(refurb)!.last_price).toBe(140);
  });

  it('control: the same prices alert when every condition counts', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 230]], 220);
    setCountAllConditions(id, true);
    now(refurb, 150);
    await check(refurb);
    expect(alerts()).toEqual([150]);
    expect(vi.mocked(sendDiscordPriceAlert).mock.calls[0]).toContain('refurb');
  });

  it('an item with only refurbished stores gets record-low alerts, compared with refurbished prices', async () => {
    const { stores: [store] } = item([['refurb', 216]]);
    await check(store);
    expect(alerts()).toEqual([]); // the same price as always
    now(store, 180);
    await check(store);
    expect(alerts()).toEqual([180]);
  });
});

describe('nothing is sent for a change to what counts', () => {
  it('at the first start with this build, or the first check after it', async () => {
    const mixed = item([['new', 249], ['refurb', 216]], 260);
    const refurb = item([['refurb', 100], ['open_box', 90]]);
    updateTracker(mixed.id, { threshold_price: 220 }, userId);
    getDb().prepare('UPDATE trackers SET count_all_conditions = NULL').run();
    getDb().prepare('UPDATE trackers SET last_price = 216 WHERE id = ?').run(mixed.id);
    initializeSchema();
    await check(...mixed.stores, ...refurb.stores);
    expect(alerts()).toEqual([]);
    expect(price(mixed.id)).toBe(249);
  });

  it('turning it on and off again and again, with checks between', async () => {
    const { id, stores } = item([['new', 249], ['refurb', 216]], 220);
    for (const on of [true, false, true, true, false, true]) {
      setCountAllConditions(id, on);
      expect(price(id)).toBe(on ? 216 : 249);
      await check(...stores);
    }
    expect(alerts()).toEqual([]);
  });

  it('but a lower price alerts, and so does one that went over the target and came back', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]], 220);
    setCountAllConditions(id, true);
    await check(refurb);
    now(refurb, 210);
    await check(refurb);
    expect(alerts()).toEqual([210]);

    const other = item([['new', 249], ['refurb', 216]], 220);
    setCountAllConditions(other.id, true);
    now(other.stores[1], 230);
    await check(other.stores[1]);
    now(other.stores[1], 216);
    await check(other.stores[1]);
    expect(alerts()).toEqual([210, 216]);
  });

  it('a new target asks afresh: the price already seen alerts', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]], 220);
    setCountAllConditions(id, true);
    updateTracker(id, { threshold_price: 218 }, userId);
    await check(refurb);
    expect(alerts()).toEqual([216]);
  });

  it('a project the change brings to its target stays quiet about that total, not about a lower one', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]]);
    const p = createProject({ user_id: userId, name: 'Desk', target_total: 220 });
    addProjectTracker({ project_id: p, tracker_id: id });
    setCountAllConditions(id, true);
    await check(refurb);
    expect(projectAlerts()).toEqual([]);
    now(refurb, 215.5);
    await check(refurb);
    expect(projectAlerts()).toEqual([215.5]);
  });

  it('a project with a new target is told about the total it has', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]]);
    const p = createProject({ user_id: userId, name: 'Desk', target_total: 220 });
    addProjectTracker({ project_id: p, tracker_id: id });
    setCountAllConditions(id, true);
    updateProject(p, { target_total: 218 });
    await check(refurb);
    expect(projectAlerts()).toEqual([216]);
  });
});

describe('relabelling a store', () => {
  it('sends nothing, now or on the first check, even when that check reads another offer at the target', async () => {
    const { id, stores: [store] } = item([['new', 249]], 220);
    expect(relabelStore(store, id, userId, 'refurb')).toBe(true);
    now(store, 216); // the same page's refurbished offer
    await check(store, store);
    expect(alerts()).toEqual([]);
    expect(price(id)).toBe(216);
    now(store, 200);
    await check(store);
    expect(alerts()).toEqual([200]);
  });

  it('nor does a project that offer brings to its target', async () => {
    const { id, stores: [store] } = item([['new', 249]]);
    const p = createProject({ user_id: userId, name: 'Desk', target_total: 220 });
    addProjectTracker({ project_id: p, tracker_id: id });
    relabelStore(store, id, userId, 'refurb');
    now(store, 216);
    await check(store, store);
    expect(projectAlerts()).toEqual([]);
  });

  it('while its page is loading: the old offer is not announced, and the next read is the first one', async () => {
    const { id, stores: [store] } = item([['new', 249]], 220);
    now(store, 210);
    const checking = checkTrackerUrl(store);
    relabelStore(store, id, userId, 'refurb');
    await checking;
    expect(getTrackerUrlById(store)!.availability).toBe('unknown');
    now(store, 205);
    await check(store, store);
    expect(alerts()).toEqual([]);
  });

  it('the last new store turns the setting on; another one leaves it', () => {
    const { id, stores: [first, second] } = item([['new', 249], ['new', 250]]);
    relabelStore(first, id, userId, 'refurb');
    expect([getTrackerById(id)!.count_all_conditions, price(id)]).toEqual([0, 250]);
    relabelStore(second, id, userId, 'open_box');
    expect([getTrackerById(id)!.count_all_conditions, price(id)]).toEqual([1, 249]);
  });

  it("refuses another user's store, and a store of another item", () => {
    const a = item([['new', 249]]), b = item([['new', 100]]);
    expect(relabelStore(a.stores[0], a.id, userId + 1, 'refurb')).toBe(false);
    expect(relabelStore(a.stores[0], b.id, userId, 'refurb')).toBe(false);
    expect(getTrackerUrlById(a.stores[0])!.condition).toBe('new');
  });
});

describe('a mark that no longer fits what was seen', () => {
  const project = (target: number, ...ids: number[]) => {
    const p = createProject({ user_id: userId, name: 'Desk', target_total: target });
    ids.forEach(tracker_id => addProjectTracker({ project_id: p, tracker_id }));
    return p;
  };
  const fail = (store: number, id: number) => {
    updateTrackerUrl(store, { status: 'dormant', consecutive_failures: 8, last_error: 'x' });
    refreshTrackerAggregates(id);
  };
  const read = async (store: number, p: number | 'sold out', manual = false) => {
    now(store, p);
    await checkTrackerUrl(store, manual);
    await check();
  };

  it('a misread neither announces the price already seen, nor hides a real drop that is confirmed', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]], 220);
    setCountAllConditions(id, true);
    for (const p of [216, 4.12, 216, 216]) await read(refurb, p);
    expect(alerts()).toEqual([]);
    await read(refurb, 90);
    expect(alerts()).toEqual([]); // held: less than half
    await read(refurb, 90);
    expect(alerts()).toEqual([90]);
  });

  it('a misread as the first read after a relabel does not silence the store', async () => {
    const { id, stores: [store] } = item([['refurb', 216]], 300);
    relabelStore(store, id, userId, 'new');
    for (const p of [4.12, 290, 290]) await read(store, p);
    expect(alerts()).toEqual([]);
    await read(store, 200);
    expect(alerts()).toEqual([200]);
  });

  it('nor does a $0 read before the switch', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]], 220);
    await read(refurb, 0);
    setCountAllConditions(id, true);
    await read(refurb, 216);
    expect(alerts()).toEqual([]);
    await read(refurb, 150);
    expect(alerts()).toEqual([150]);
  });

  it('sold out and back under a new label: announced once, and a later drop alerts', async () => {
    const { id, stores: [store] } = item([['refurb', 216]], 250);
    relabelStore(store, id, userId, 'new');
    await read(store, 'sold out');
    await read(store, 245);
    expect(alerts()).toEqual([245]);
    await read(store, 220);
    expect(alerts()).toEqual([245, 220]);
  });

  it('"Check now" right after the switch does not announce what is on the page', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]], 220);
    setCountAllConditions(id, true);
    await read(refurb, 216, true);
    await read(refurb, 216);
    expect(alerts()).toEqual([]);
    await read(refurb, 210, true);
    expect(alerts()).toEqual([210]);
  });

  it("a project goes by the new label's first price, not the old offer's", async () => {
    const { id, stores: [store] } = item([['refurb', 216]]);
    setCountAllConditions(id, false);
    project(300, id);
    relabelStore(store, id, userId, 'new');
    await read(store, 290);
    await read(store, 290);
    expect(projectAlerts()).toEqual([]);
    await read(store, 230);
    expect(projectAlerts()).toEqual([230]);
  });

  it('a project that was at its target only while the switch was on is told when it gets there', async () => {
    const { id, stores: [store, refurb] } = item([['new', 600], ['refurb', 400]]);
    project(500, id);
    setCountAllConditions(id, true);
    setCountAllConditions(id, false);
    await read(refurb, 400);
    expect(projectAlerts()).toEqual([]);
    await read(store, 450);
    expect(projectAlerts()).toEqual([450]);
  });

  it('a project with other items than the total it was quiet about starts afresh', async () => {
    const { id } = item([['new', 249], ['refurb', 216]]);
    const p = project(230, id);
    setCountAllConditions(id, true);
    const other = item([['new', 10]]);
    addProjectTracker({ project_id: p, tracker_id: other.id });
    await read(other.stores[0], 9);
    expect(projectAlerts()).toEqual([225]);
  });

  it.each([
    ['its new store was failing', 600, true],
    ['its new store had no price yet', null, false],
  ])('the same when %s: switched on and off, then it recovers within the target', async (_, first, failing) => {
    const { id, stores: [store] } = item([['new', first], ['refurb', 400]]);
    project(500, id);
    if (failing) fail(store, id);
    setCountAllConditions(id, true);
    setCountAllConditions(id, false);
    await read(store, 450);
    expect(projectAlerts()).toEqual([450]);
  });

  it.each([600, null])('the same when the refurbished store is removed instead (new store at %s)', async first => {
    const { id, stores: [store, refurb] } = item([['new', first], ['refurb', 400]]);
    project(500, id);
    setCountAllConditions(id, true);
    expect(removeStore(refurb, id).deleted).toBe(true);
    await read(store, 450);
    expect(projectAlerts()).toEqual([450]);
  });

  it('a store that could not be removed changes nothing: the total already seen stays quiet', async () => {
    const { id, stores: [, refurb] } = item([['new', 600], ['refurb', 400]]);
    const p = project(500, id);
    setCountAllConditions(id, true);
    await read(refurb, 410);
    expect(removeStore(999999, id)).toMatchObject({ deleted: false, notFound: true });
    expect(getProjectById(p)!.quiet_total).toBe(400);
    await read(refurb, 405);
    expect(projectAlerts()).toEqual([]);
  });

  it('the same when it was archived in between', async () => {
    const { id, stores: [store] } = item([['new', 600], ['refurb', 400]]);
    const p = project(500, id);
    setCountAllConditions(id, true);
    updateProject(p, { name: 'Desk 2' });
    expect(getProjectById(p)!.quiet_total).toBe(400);
    updateProject(p, { status: 'archived' });
    setCountAllConditions(id, false);
    updateProject(p, { status: 'active' });
    await read(store, 450);
    expect(projectAlerts()).toEqual([450]);
  });

  it('another item failing when the switch goes on: its return at the old price is not news', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]]);
    const other = item([['new', 10]]);
    project(230, id, other.id);
    fail(other.stores[0], other.id);
    setCountAllConditions(id, true);
    await read(refurb, 216);
    await read(other.stores[0], 10);
    expect(projectAlerts()).toEqual([]);
    await read(other.stores[0], 8);
    expect(projectAlerts()).toEqual([224]);
  });

  it('nor when the project was within its target before that item failed', async () => {
    const { id } = item([['new', 249], ['refurb', 216]]);
    const other = item([['new', 10]]);
    project(300, id, other.id);
    fail(other.stores[0], other.id);
    setCountAllConditions(id, true);
    await read(other.stores[0], 10);
    expect(projectAlerts()).toEqual([]);
  });

  it('a project without one of its items starts afresh too', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]]);
    const other = item([['new', 10]]);
    const p = project(230, id, other.id);
    setCountAllConditions(id, true);
    removeProjectTracker(p, other.id);
    addProjectTracker({ project_id: p, tracker_id: other.id });
    await read(refurb, 216);
    expect(projectAlerts()).toEqual([226]);
    removeProjectTracker(p, other.id);
    getDb().prepare('UPDATE projects SET quiet_total = 1 WHERE id = ?').run(p);
    removeProjectTracker(p, id);
    expect(getProjectById(p)!.quiet_total).toBeNull();
  });

  it('a misread total does not make the total already seen news again', async () => {
    const { id, stores: [, refurb] } = item([['new', 249], ['refurb', 216]]);
    project(220, id);
    setCountAllConditions(id, true);
    for (const p of [216, 4.12, 216]) await read(refurb, p);
    expect(projectAlerts()).toEqual([4.12]); // projects have no misread guard
    await read(refurb, 200);
    expect(projectAlerts()).toEqual([4.12, 200]);
  });

  it('quietAfter: a confirmed drop ends the mark, a $0 read never does', () => {
    const now = { target: 220, restocked: false, priorPrices: [216, 216, 216], confirming: false };
    expect(quietAfter(216, 90, now)).toBe(216);
    expect(quietAfter(216, 90, { ...now, confirming: true })).toBeNull();
    expect(quietAfter(216, 0, { ...now, restocked: true })).toBe(216);
  });

  it("a project's total from a misread first price does not silence it", async () => {
    const { id, stores: [store] } = item([['new', 249]]);
    project(220, id);
    relabelStore(store, id, userId, 'refurb');
    for (const p of [4.12, 216, 216]) await read(store, p);
    expect(projectAlerts()).toEqual([]);
    await read(store, 200);
    expect(projectAlerts()).toEqual([200]);
  });

  it("a label changed while the page loads: no project hears of the old label's offer", async () => {
    const { id, stores: [store] } = item([['refurb', 216]]);
    setCountAllConditions(id, false);
    project(220, id);
    now(store, 210);
    const checking = checkTrackerUrl(store);
    relabelStore(store, id, userId, 'new');
    await checking;
    await check();
    expect(projectAlerts()).toEqual([]);
  });
});

describe('the only new store stops working', () => {
  it('sold out: the last new price stays, and the refurbished one never takes its place', async () => {
    const { id, stores: [store, refurb] } = item([['new', 249], ['refurb', 216]], 220);
    now(store, 'sold out');
    await check(store, refurb);
    expect(price(id)).toBe(249);
    expect(alerts()).toEqual([]);
  });

  it('failing: the item shows as failing though its refurbished store works', async () => {
    const { id, stores: [store, refurb] } = item([['new', 249], ['refurb', 216]]);
    updateTrackerUrl(store, { status: 'dormant', last_error: 'Could not read this page', consecutive_failures: 8 });
    await check(refurb);
    expect(getTrackerById(id)).toMatchObject({ status: 'error', last_error: 'Could not read this page', last_price: 249 });
  });
});
