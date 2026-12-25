import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  addPriceRecord, addProjectTracker, addTrackerUrl, createProject, createPurchase, createTracker, deleteTrackerUrl,
  generateOrGetWishlistShareToken, getBasketMembersForProject, getDailyMinHistoryForTracker, getPublicWishlistByToken, getRecentLowTiers,
  refreshTrackerAggregates, searchTrackersByName, setTrackerWishlistFlag, updateTrackerUrl, type TrackerUrlCondition,
} from './queries.js';
import { setCountAllConditions } from './condition-changes.js';
import { FAILED_BY_HAND_NOTE, knownSoldOut, readingCountsSql } from './counting.js';
import { trackersForReminder } from './inactivity.js';
import { trackerLine } from '../inactivity/emails.js';
import { evaluateBasket } from '../projects/basket.js';
import { memberPrice } from '../notifications/condition-label.js';
import { gatherDigestData } from '../digest/data.js';
import { renderDigestHtml, renderDigestText } from '../digest/build.js';
import trackersRouter from '../routes/trackers.js';
import pricesRouter from '../routes/prices.js';
import wishlistRouter from '../routes/wishlist.js';
import publicWishlistRouter from '../routes/public-wishlist.js';

let userId: number;
function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { (req as unknown as { user: object }).user = { userId, role: 'user' }; next(); });
  a.use('/trackers', trackersRouter);
  a.use('/trackers', pricesRouter);
  a.use('/wishlist', wishlistRouter);
  return a;
}
const NEW_URL = 'https://shop.example/lamp', REFURB_URL = 'https://outlet.example/lamp-refurb';

/** An item with a new store and a refurbished one at $216, read daily for 40 days. */
function lamp(newPrice: number | null, target: number | null = null) {
  const t = createTracker({ name: 'Lamp', url: NEW_URL, threshold_price: target, user_id: userId });
  const store = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').pluck().get(t.id) as number;
  const refurb = addTrackerUrl(t.id, REFURB_URL, 'refurb').id;
  for (const [s, p] of [[store, newPrice], [refurb, 216]] as const) {
    if (p === null) continue;
    for (let d = 39; d >= 0; d--) {
      const id = Number(addPriceRecord(t.id, p, 'USD', s, 'json-ld', '')?.id);
      getDb().prepare(`UPDATE price_history SET scraped_at = datetime('now', ?) WHERE id = ?`).run(`-${d} days`, id);
    }
    updateTrackerUrl(s, { last_price: p, availability: 'in_stock', last_checked_at: '2026-12-20 00:00:00' });
  }
  refreshTrackerAggregates(t.id);
  return { id: t.id, store, refurb };
}
const get = async (path: string) => (await request(app()).get(path)).body;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  userId = Number(db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')`).run().lastInsertRowid);
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('new by default: the refurbished price is shown apart, never as the price', () => {
  it('in the list, the item, its figures, and the daily lows alerts compare with', async () => {
    const { id, refurb } = lamp(249);
    for (const t of [(await get('/trackers')).find((x: { id: number }) => x.id === id), await get(`/trackers/${id}`)]) {
      expect(t).toMatchObject({
        last_price: 249, count_all_conditions: 0, price_url: NEW_URL, price_condition: 'new', price_gap: null,
        uncounted: { tracker_url_id: refurb, url: REFURB_URL, condition: 'refurb', price: 216 },
      });
    }
    expect((await get(`/trackers/${id}/stats`)).windows.all.min).toBe(249);
    expect((await get('/trackers/stats'))[id].min_price).toBe(249);
    expect(new Set((await get('/trackers/sparklines'))[id].map((p: number | { price: number }) => (typeof p === 'number' ? p : p.price)))).toEqual(new Set([249]));
    expect(new Set(getDailyMinHistoryForTracker(id).map(d => d.price))).toEqual(new Set([249]));
  });

  it('turning the setting on counts it everywhere, by name, through the API', async () => {
    const { id } = lamp(249);
    const { status, body } = await request(app()).put(`/trackers/${id}`).send({ count_all_conditions: true });
    expect(status).toBe(200);
    expect(body).toMatchObject({ last_price: 216, count_all_conditions: 1, price_url: REFURB_URL, price_condition: 'refurb', uncounted: null });
    expect((await get(`/trackers/${id}/stats`)).windows.all.min).toBe(216);
    expect((await request(app()).put(`/trackers/${id}`).send({ count_all_conditions: 'yes' })).status).toBe(400);
  });

  it('an item added as refurbished starts with the setting on; one added as new, off', () => {
    const counts = (condition: TrackerUrlCondition) =>
      createTracker({ name: 'x', url: `https://shop.example/${condition}`, user_id: userId, condition }).count_all_conditions;
    expect((['new', 'refurb', 'open_box', 'warehouse'] as const).map(counts)).toEqual([0, 1, 1, 1]);
  });

  it("a removed refurbished store's past stays uncounted, and counts again with the setting", () => {
    const { id, refurb } = lamp(249);
    deleteTrackerUrl(refurb, id);
    const low = () => Math.min(...getDailyMinHistoryForTracker(id).map(d => d.price));
    expect(low()).toBe(249);
    setCountAllConditions(id, true);
    expect(low()).toBe(216);
  });

  it('an old item with no store rows at all still counts what it has', () => {
    const { id } = lamp(249);
    getDb().prepare('DELETE FROM tracker_urls WHERE tracker_id = ?').run(id);
    getDb().prepare('UPDATE price_history SET condition = NULL WHERE price = 249').run();
    expect(getDb().prepare(`SELECT COUNT(*) FROM price_history p WHERE price = 249 AND ${readingCountsSql('p')}`).pluck().get()).toBe(40);
  });

  it('what a purchase saved is measured from the new price, unless it was bought refurbished', () => {
    const { id, store, refurb } = lamp(249);
    getDb().prepare(`UPDATE price_history SET scraped_at = datetime('now', '-90 days') WHERE id = (SELECT MIN(id) FROM price_history WHERE tracker_url_id = ?)`).run(refurb);
    const first = (seller: number) => {
      const purchase = createPurchase(id, { purchase_price: 200, tracker_url_id: seller }, { keep_watching: true });
      getDb().prepare('DELETE FROM purchases').run();
      getDb().prepare(`UPDATE trackers SET status = 'active'`).run();
      return purchase.first_price;
    };
    expect(first(store)).toBe(249);
    expect(first(refurb)).toBe(216);
  });
});

describe('an item with no new price: said as such, never $0, never the refurbished price as its own', () => {
  it('never priced: the item has no price anywhere', async () => {
    const { id } = lamp(null, 230);
    const t = await get(`/trackers/${id}`);
    expect(t).toMatchObject({ last_price: null, price_url: null, price_condition: null, price_gap: 'no_new_price', price_gap_reason: 'unavailable', uncounted: { price: 216 } });
    expect(t.ai_verdict_tier ?? null).toBeNull();
    const list = (await get('/trackers'))[0];
    expect([list.last_price, list.best_seller_url]).toEqual([null, null]);
    expect((await get(`/trackers/${id}/stats`)).windows.all.min).toBeNull();
    expect((await get('/trackers/stats'))[id]).toBeUndefined();
  });

  it('its new store sold out, or gone: the reason is given, and the last new price is marked as not one to buy at', async () => {
    const { id, store } = lamp(249);
    updateTrackerUrl(store, { availability: 'out_of_stock' });
    refreshTrackerAggregates(id);
    expect(await get(`/trackers/${id}`)).toMatchObject({ last_price: 249, price_gap: 'no_new_price', price_gap_reason: 'out_of_stock' });
    updateTrackerUrl(store, { availability: 'in_stock', status: 'dormant', last_error: 'x', consecutive_failures: 8 });
    refreshTrackerAggregates(id);
    expect(await get(`/trackers/${id}`)).toMatchObject({ price_gap: 'no_new_price', price_gap_reason: 'unavailable', status: 'error' });
    deleteTrackerUrl(store, id);
    refreshTrackerAggregates(id);
    expect(await get(`/trackers/${id}`)).toMatchObject({ last_price: null, price_gap: 'no_new_store', count_all_conditions: 0 });
  });

  it('a project waits for a price instead of adding the refurbished one, and its lists say "no price"', () => {
    const { id } = lamp(null);
    const p = createProject({ user_id: userId, name: 'Desk', target_total: 500 });
    addProjectTracker({ project_id: p, tracker_id: id });
    const members = getBasketMembersForProject(p);
    expect(members[0]).toMatchObject({ last_price: null, price_condition: null, price_gap: 'no_new_price' });
    expect(evaluateBasket({ target_total: 500 } as never, members)).toMatchObject({ eligible: false, items_with_price: 0 });
    expect(memberPrice(members[0], 'USD')).toBe('no price');
    setCountAllConditions(id, true);
    expect(memberPrice(getBasketMembersForProject(p)[0], 'USD')).toMatch(/^\$216\.00 \(.*refurb.*\)$/i);
  });

  it('the wishlist, for its owner and for guests, has no price, and links to the new store', async () => {
    const { id } = lamp(null);
    setTrackerWishlistFlag(id, userId, true);
    const guest = () => getPublicWishlistByToken(generateOrGetWishlistShareToken(userId))!.items[0];
    expect((await get('/wishlist/me')).items[0]).toMatchObject({ last_price: null, price_gap: 'no_new_price' });
    expect(guest()).toMatchObject({ last_price: null, price_condition: null, no_new_price: true, url: NEW_URL });
    setCountAllConditions(id, true);
    expect(guest()).toMatchObject({ last_price: 216, price_condition: 'refurb', no_new_price: false, url: REFURB_URL });
  });

  it('sold out at its only new store: guests and the reminder get no price to buy at, search says why', async () => {
    const { id, store } = lamp(249, 260);
    const other = createTracker({ name: 'Chair', url: 'https://shop.example/chair', threshold_price: null, user_id: userId });
    setTrackerWishlistFlag(id, userId, true);
    const names = () => trackersForReminder(userId).top.map(t => t.name);
    getDb().prepare("UPDATE trackers SET last_checked_at = CASE id WHEN ? THEN '2026-12-21 00:00:00' ELSE '2026-12-20 00:00:00' END").run(other.id);
    expect(names()).toEqual(['Lamp', 'Chair']); // under its target, so first
    updateTrackerUrl(store, { availability: 'out_of_stock' });
    refreshTrackerAggregates(id);
    getDb().prepare("UPDATE trackers SET last_checked_at = CASE id WHEN ? THEN '2026-12-21 00:00:00' ELSE '2026-12-20 00:00:00' END").run(other.id);
    expect(names()).toEqual(['Chair', 'Lamp']);
    expect(trackerLine(trackersForReminder(userId).top[1])).toBe('Lamp: no new price at the moment');
    expect(getPublicWishlistByToken(generateOrGetWishlistShareToken(userId))!.items[0])
      .toMatchObject({ last_price: null, no_new_price: true, url: NEW_URL });
    expect(searchTrackersByName(userId, 'lamp')).toEqual([expect.objectContaining({ price_gap: 'no_new_price' })]);
    setCountAllConditions(id, true);
    expect(searchTrackersByName(userId, 'lamp')).toEqual([expect.objectContaining({ price_gap: null, price_condition: 'refurb' })]);
  });

  it('"out of stock" on the wishlist only when every store that counts is known to be out', async () => {
    const { id, store, refurb } = lamp(249);
    setTrackerWishlistFlag(id, userId, true);
    const token = generateOrGetWishlistShareToken(userId);
    const said = async () => {
      const guest = getPublicWishlistByToken(token)!.items[0].out_of_stock;
      expect((await get('/wishlist/me')).items[0].out_of_stock).toBe(guest); // the owner is told the same
      return guest;
    };
    expect(await said()).toBe(false);
    const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    for (const s of [store, refurb]) updateTrackerUrl(s, { last_checked_at: ago(0) });
    updateTrackerUrl(store, { availability: 'out_of_stock' });
    expect(await said()).toBe(true); // the refurbished store has it, but doesn't count
    setCountAllConditions(id, true);
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { availability: 'unknown' });
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { availability: 'out_of_stock' });
    expect(await said()).toBe(true);
    // Not known any more: a store that can't be read, one given up on, an item that isn't checked.
    updateTrackerUrl(refurb, { consecutive_failures: 1 });
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { consecutive_failures: 0, status: 'dormant' });
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { status: 'active' });
    expect(await said()).toBe(true);
    // A failed check by hand leaves only its note.
    updateTrackerUrl(refurb, { last_error: FAILED_BY_HAND_NOTE });
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { last_error: null });
    // Not checked for its interval (six hours) and two days more.
    updateTrackerUrl(refurb, { last_checked_at: ago(2.2) });
    expect(await said()).toBe(true);
    updateTrackerUrl(refurb, { last_checked_at: ago(2.3) });
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { last_checked_at: null });
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { last_checked_at: ago(0) });
    // Handed to the patient browser, which hasn't loaded it since.
    updateTrackerUrl(refurb, { fetch_via: 'browser_box' });
    const load = getDb().prepare('INSERT INTO browser_box_loads (job_id, tracker_url_id, host, at_ms) VALUES (1, ?, ?, ?)');
    expect(await said()).toBe(false);
    load.run(refurb, 'outlet.example', Date.now() - 2 * 86400000);
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { last_checked_at: ago(0.1) });
    load.run(refurb, 'outlet.example', Date.now()); // handed the page, no answer yet
    expect(await said()).toBe(false);
    updateTrackerUrl(refurb, { last_checked_at: ago(0) });
    expect(await said()).toBe(true);
    // Its owner's checks are paused, or the account is off.
    const owner = (set: string) => getDb().prepare(`UPDATE users SET ${set} WHERE id = ?`).run(userId);
    owner("paused_at = '2026-12-01 00:00:00'");
    expect(await said()).toBe(false);
    owner('paused_at = NULL, is_active = 0');
    expect(knownSoldOut([id]).has(id)).toBe(false);
    owner('is_active = 1');
    expect(await said()).toBe(true);
    getDb().prepare("UPDATE trackers SET status = 'paused' WHERE id = ?").run(id);
    expect(await said()).toBe(false);
    // No store that counts at all.
    getDb().prepare("UPDATE trackers SET status = 'active' WHERE id = ?").run(id);
    setCountAllConditions(id, false);
    deleteTrackerUrl(store, id);
    expect(await said()).toBe(false);
  });

  it('no store that counts: a guest gets no link to the refurbished one', async () => {
    const { id, store } = lamp(249);
    deleteTrackerUrl(store, id);
    refreshTrackerAggregates(id);
    setTrackerWishlistFlag(id, userId, true);
    const token = generateOrGetWishlistShareToken(userId);
    const guest = async () => (await request(express().use('/w', publicWishlistRouter)).get(`/w/${token}`)).body.items[0];
    expect(await guest()).toMatchObject({ url: null, last_price: null, no_new_price: true });
    setCountAllConditions(id, true);
    expect(await guest()).toMatchObject({ url: REFURB_URL, last_price: 216, price_condition: 'refurb' });
  });

  it('past refurbished alerts are in the digest and the record-low chips only while refurbished counts', () => {
    const { id, store, refurb } = lamp(249, 260);
    const add = (type: string, s: number, condition: string | null) => getDb().prepare(
      "INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, channel, alert_type, condition) VALUES (?, ?, 200, 260, 'ntfy', ?, ?)",
    ).run(id, s, type, condition);
    for (const type of ['threshold', 'low_all_time', 'back_in_stock']) add(type, refurb, 'refurb');
    const counts = () => {
      const d = gatherDigestData(userId, Date.now());
      return [d.unclaimedWins.length, d.recordLows.length, d.restocks.length, getRecentLowTiers(userId).size];
    };
    expect(counts()).toEqual([0, 0, 0, 0]);
    setCountAllConditions(id, true);
    expect(counts()).toEqual([1, 1, 1, 1]);
    setCountAllConditions(id, false);
    for (const type of ['threshold', 'low_all_time', 'back_in_stock']) add(type, store, null);
    expect(counts()).toEqual([1, 1, 1, 1]);
  });

  it('the CSV lists every reading with its condition', async () => {
    const { id } = lamp(null);
    const { text } = await request(app()).get(`/trackers/${id}/export`);
    const [head, ...rows] = text.trim().split(/\r?\n/);
    expect(head).toMatch(/,"condition"$/);
    expect(rows).toHaveLength(40);
    expect(rows.every(r => r.endsWith(',"refurb"'))).toBe(true);
  });

  it('the reminder email and the weekly digest', () => {
    const { id, refurb } = lamp(null, 230);
    const line = () => trackerLine(trackersForReminder(userId).top[0]);
    expect(line()).toBe('Lamp: no new price at the moment');
    const digest = () => gatherDigestData(userId, Date.now());
    getDb().prepare(`UPDATE price_history SET price = 300 WHERE tracker_url_id = ? AND scraped_at < datetime('now', '-3 days')`).run(refurb);
    expect(digest().drops).toEqual([]);
    setCountAllConditions(id, true);
    expect(line()).toMatch(/\$216\.00 \(.*refurb.*\)/i);
    expect(digest().drops).toEqual([expect.objectContaining({ from: 300, to: 216, condition: 'refurb' })]);
    for (const text of [renderDigestText(digest(), 'https://x.example').body, renderDigestHtml(digest(), 'https://x.example')]) {
      expect(text).toMatch(/\$216\.00 \(.*refurb.*\)/i);
    }
  });
});
