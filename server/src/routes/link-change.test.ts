import { createHash, randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The page load and the senders are fakes; everything between them is real.
vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
  sendDiscordBasketAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../net/egress.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../net/egress.js')>()),
  assertAllowedUrl: vi.fn().mockResolvedValue(undefined),
}));

import { createAppKey } from '../app-keys/keys.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { authMiddleware } from '../auth/middleware.js';
import { _resetForTests as resetCrypto, initSettingsCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { createIntent, approveIntent } from '../db/purchase-intents.js';
import {
  addPriceRecord, addProjectTracker, addTrackerUrl, createProject, createPurchase, createTracker, getDailyMinHistoryForTracker, getProjectById, getRecentSuccessfulPricesForTracker, getStatsForNormalizedUrl, getTrackerById, getTrackerUrlsForTracker,
  refreshTrackerAggregates, setSetting, updateTrackerUrl, type TrackerUrlCondition,
} from '../db/queries.js';
import { getDailyLows } from '../db/advice.js';
import { removeStore, setCountAllConditions } from '../db/condition-changes.js';
import { readingCountsSql } from '../db/counting.js';
import { gatherDigestData } from '../digest/data.js';
import { initializeSchema } from '../db/schema.js';
import { assertAllowedUrl, EgressBlockedError } from '../net/egress.js';
import { sendDiscordBasketAlert, sendDiscordErrorAlert, sendDiscordPriceAlert } from '../notifications/discord.js';
import { checkTrackerUrl, waitForBackgroundAlerts } from '../scheduler/cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { PREVIEW_TTL_MS, _resetPreviewsForTests } from '../scraper/preview-cache.js';
import { ScrapeError } from '../scraper/retry.js';
import priceRoutes from './prices.js';
import trackerRoutes from './trackers.js';

// Made-up users, stores and products only: this repo is public.
const OLD = 'https://shop.example/lamp';
const NEW = 'https://other.example/lamp-2';
type Page = { price?: number; name?: string | null; soldOut?: boolean; at?: string; readOnUrl?: string | null; fails?: Error };
const PAGES = new Map<string, Page>();

let app: express.Express;
let userId: number;
let cookie: string;

function seedUser(email: string, role = 'user'): { id: number; cookie: string } {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Dana', ?, 1)`,
  ).run(email, role).lastInsertRowid);
  return { id, cookie: `access_token=${sessionToken({ userId: id, email, role })}` };
}

/** A lamp at $100 for 60 days at its one store, or at each of `stores`. */
function lamp(opts: { target?: number | null; owner?: number; stores?: Array<[string, TrackerUrlCondition]> } = {}) {
  const stores = opts.stores ?? [[OLD, 'new']];
  const t = createTracker({ name: 'My lamp', url: stores[0][0], threshold_price: opts.target ?? null, user_id: opts.owner ?? userId, condition: stores[0][1] });
  for (const [url, condition] of stores.slice(1)) addTrackerUrl(t.id, url, condition);
  const rows = getTrackerUrlsForTracker(t.id);
  for (const s of rows) {
    for (let d = 60; d >= 1; d--) {
      const row = addPriceRecord(t.id, 100, 'USD', s.id, 'json-ld');
      getDb().prepare(`UPDATE price_history SET scraped_at = datetime('now', ?) WHERE id = ?`).run(`-${d} days`, row.id);
    }
    updateTrackerUrl(s.id, { last_price: 100, availability: 'in_stock' });
  }
  refreshTrackerAggregates(t.id);
  return { id: t.id, store: rows[0].id, stores: rows.map(r => r.id) };
}

const post = (path: string, body: object, who = cookie) => request(app).post(`/api/trackers${path}`).set('Cookie', who).send(body);
const look = (item: { id: number; store: number }, url = NEW, condition = 'new', who = cookie) =>
  post(`/${item.id}/urls/${item.store}/link/check`, { url, condition }, who);
const confirm = (item: { id: number; store: number }, seen: unknown, url = NEW, condition = 'new', who = cookie) =>
  post(`/${item.id}/urls/${item.store}/link`, { url, condition, seen }, who);
/** Check the link and confirm what was read. */
async function change(item: { id: number; store: number }, url = NEW, condition = 'new', who = cookie) {
  const seen = await look(item, url, condition, who);
  expect(seen.status).toBe(200);
  const res = await confirm(item, seen.body.reading, url, condition, who);
  expect(res.status).toBe(200);
  expect(res.body.changed).toBe(true);
  return getTrackerUrlsForTracker(item.id);
}
const storesOf = (item: { id: number }) => getTrackerUrlsForTracker(item.id);
const history = (item: { id: number }) =>
  getDb().prepare('SELECT price, tracker_url_id, condition FROM price_history WHERE tracker_id = ? ORDER BY id').all(item.id) as
    Array<{ price: number; tracker_url_id: number | null; condition: string | null }>;
const alerts = async () => {
  await waitForBackgroundAlerts();
  await new Promise(r => setTimeout(r, 20)); // projects are looked at in the background
  return vi.mocked(sendDiscordPriceAlert).mock.calls.map(c => c[1]);
};
const reads = () => vi.mocked(extractPrice).mock.calls.length;

beforeEach(() => {
  vi.clearAllMocks();
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  _resetPreviewsForTests();
  PAGES.clear();
  PAGES.set(NEW, { price: 90, name: 'Lamp, second edition' });
  vi.mocked(extractPrice).mockImplementation(async url => {
    const p = PAGES.get(url);
    if (!p) throw new ScrapeError('HTTP 404', false, 404);
    if (p.fails) throw p.fails;
    const finalUrl = p.at ?? url;
    const title = p.name === undefined ? 'Lamp' : p.name;
    return (p.soldOut ? { outOfStock: true, finalUrl, title } : { price: p.price, currency: 'USD', strategy: 'json-ld', finalUrl, title, ...('readOnUrl' in p ? { readOnUrl: p.readOnUrl } : {}) }) as never;
  });
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/trackers', authMiddleware, trackerRoutes);
  app.use('/api/trackers', authMiddleware, priceRoutes);
  ({ id: userId, cookie } = seedUser('dana@household.example'));
  setSetting('discord_webhook_url', 'https://discord.example/api/webhooks/made-up', userId);
  setSetting('discord_cooldown_hours', '0', userId);
});

afterEach(() => {
  vi.useRealTimers();
  _setDbForTesting(null);
  resetCrypto();
});

describe('checking a new link', () => {
  it('shows what the server read, and changes nothing', async () => {
    const item = lamp();
    const before = storesOf(item);
    const res = await look(item);
    expect(res.body).toEqual({
      reading: { name: 'Lamp, second edition', price: 90, currency: 'USD', url: NEW },
      was_here: false, goes_back: false, at_target: false, counts: true, turns_on: false,
    });
    expect(storesOf(item)).toEqual(before);
    expect(history(item)).toHaveLength(60);
  });

  it('says why it cannot be read, and leaves the failing old store exactly as it was', async () => {
    const item = lamp();
    updateTrackerUrl(item.store, { consecutive_failures: 2, last_error: 'made-up', failure_kind: 'listing_gone', status: 'dormant', dormant_step: 1, next_retry_at: '2030-01-01 00:00:00' });
    const before = storesOf(item);
    PAGES.delete(NEW);
    const res = await look(item);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ kind: 'listing_gone', error: expect.stringContaining('Check the link') });
    expect(storesOf(item)).toEqual(before);
    expect(sendDiscordErrorAlert).not.toHaveBeenCalled();
  });

  it.each([
    ['the page it already has', OLD, 'same_page'],
    ['the same page with tracking added', `${OLD}?utm_source=made-up`, 'same_page'],
    ['another store of the item', 'https://third.example/lamp', 'already_here'],
    ['a store in another currency', 'https://www.amazon.co.uk/dp/B0MADEUP01', 'other_currency'],
  ])('refuses %s', async (_, url, code) => {
    PAGES.set(url, { price: 90 });
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    const res = await look(item, url);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(code);
    expect((await confirm(item, null, url)).body.code).toBe(code);
    expect(storesOf(item)).toHaveLength(2);
  });

  it.each([
    ['the page it already has', OLD, 'same_page'],
    ['another store of the item', 'https://third.example/lamp', 'already_here'],
    ['a store in another currency', 'https://www.amazon.co.uk/dp/B0MADEUP01', 'other_currency'],
  ])('goes by where a link leads: a short link to %s', async (_, at, code) => {
    PAGES.set(NEW, { price: 90, at });
    const res = await look(lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(code);
  });

  it('a store that is not in the item\'s currency may get a link in its own, and no other', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://www.amazon.co.uk/dp/B0MADEUP01', 'new']] });
    const uk = { id: item.id, store: item.stores[1] };
    const moved = 'https://www.amazon.co.uk/dp/B0MADEUP02';
    PAGES.set(moved, { price: 80 });
    expect((await look(uk, moved)).body.reading.currency).toBe('GBP');
    expect((await look(uk)).body.code).toBe('other_currency');
  });

  it('goes by the currency of the page a store was read on; a short link never read has none yet', async () => {
    const item = lamp({ stores: [['https://amzn.eu/d/madeup1', 'new']] });
    const de = 'https://www.amazon.de/dp/B0MADEUP01';
    PAGES.set(de, { price: 80 });
    getDb().prepare('DELETE FROM price_history').run();
    getDb().prepare('UPDATE tracker_urls SET last_price = NULL').run();
    expect((await look(item, de)).status).toBe(200);
    getDb().prepare(`UPDATE tracker_urls SET page_key = 'amazon.co.uk/dp/B0MADEUP01'`).run();
    expect((await look(item, de)).body.code).toBe('other_currency');
    getDb().prepare(`UPDATE tracker_urls SET page_key = 'amazon.de/dp/B0MADEUP09'`).run();
    expect((await look(item, de)).status).toBe(200);
  });

  it('a short link that has prices is in their currency, also when its last page could not be named', async () => {
    const item = lamp({ stores: [['https://a.co/d/madeup1', 'new']] });
    getDb().prepare(`UPDATE tracker_urls SET page_key = ''`).run();
    const de = 'https://www.amazon.de/dp/B0MADEUP01';
    PAGES.set(de, { price: 80 });
    const all = () => ['trackers', 'tracker_urls', 'price_history', 'replaced_links', 'notifications'].map(t => getDb().prepare(`SELECT * FROM ${t}`).all());
    const before = all();
    const seen = { name: 'Lamp', price: 80, currency: 'EUR', url: de };
    for (const res of [await look(item, de), await confirm(item, seen, de)]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('other_currency');
    }
    expect(all()).toEqual(before);
  });

  it('so is a short link that took the place of one with prices while its page was sold out', async () => {
    const item = lamp();
    const short = 'https://a.co/d/madeup1';
    PAGES.set(short, { soldOut: true });
    const [store] = await change(item, short);
    expect(store.last_price).toBeNull();
    getDb().prepare('UPDATE tracker_urls SET page_key = NULL').run();
    const de = 'https://www.amazon.de/dp/B0MADEUP01';
    PAGES.set(de, { price: 80 });
    PAGES.set(NEW, { price: 90 });
    const at = { id: item.id, store: store.id };
    expect((await look(at, de)).body.code).toBe('other_currency');
    expect((await look(at)).status).toBe(200);
  });

  it('a page that is a store of the item under another label is not a duplicate', async () => {
    const item = lamp({ stores: [[OLD, 'new'], [NEW, 'refurb']] });
    expect((await look(item)).status).toBe(200);
  });

  it('a store that turns us all away is refused without loading it', async () => {
    const res = await look(lamp(), 'https://www.homedepot.com/p/made-up-lamp/100000001');
    expect(res.status).toBe(422);
    expect(res.body.kind).toBe('blocked');
    expect(reads()).toBe(0);
  });

  it('only for the owner, and only at an address they may use', async () => {
    const item = lamp();
    const other = seedUser('sam@household.example');
    expect((await look(item, NEW, 'new', other.cookie)).status).toBe(404);
    expect((await confirm(item, null, NEW, 'new', other.cookie)).status).toBe(404);
    // Another user's store, through an item of one's own: as one that isn't there.
    const theirs = lamp({ owner: other.id });
    expect((await look({ id: item.id, store: theirs.store })).body.code).toBe('changed');

    vi.mocked(assertAllowedUrl).mockRejectedValue(new EgressBlockedError('private address', '10.0.0.8', 'made-up'));
    for (const res of [await look(item, 'http://10.0.0.8/lamp'), await confirm(item, null, 'http://10.0.0.8/lamp')]) {
      expect(res.status).toBe(400);
      expect(res.body.error).not.toContain('10.0.0.8');
    }
    vi.mocked(assertAllowedUrl).mockResolvedValue(undefined);
    expect(reads()).toBe(0);
  });
});

describe('confirming it', () => {
  it("puts the new link in the old one's place, and keeps the item and its history", async () => {
    const item = lamp({ target: 50, stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    const [first, second] = await change(item);
    expect(first).toMatchObject({ url: NEW, position: 0, last_price: 90, availability: 'in_stock', status: 'active' });
    expect(first.id).not.toBe(item.store);
    expect(second.id).toBe(item.stores[1]);
    expect(getTrackerById(item.id)).toMatchObject({ name: 'My lamp', url: NEW, normalized_url: 'other.example/lamp-2', threshold_price: 50, last_price: 90 });
    // The old readings stay, as a removed store's; the new page was read once.
    expect(history(item).filter(r => r.tracker_url_id === null)).toEqual(Array(60).fill({ price: 100, tracker_url_id: null, condition: 'new' }));
    expect(history(item).at(-1)).toMatchObject({ price: 90, tracker_url_id: first.id });
    expect(reads()).toBe(1);
    expect(await alerts()).toEqual([]);
  });

  it('a store that is not the main one: its place too, and the item keeps its own link', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new'], ['https://fourth.example/lamp', 'new']] });
    const stores = await change({ id: item.id, store: item.stores[1] });
    expect(stores.map(s => s.url)).toEqual([OLD, NEW, 'https://fourth.example/lamp']);
    expect(getTrackerById(item.id)!.url).toBe(OLD);
  });

  it('saves its own reading, not what the browser sends', async () => {
    const item = lamp();
    const { reading } = (await look(item)).body;
    for (const wrong of [{ ...reading, price: 1 }, { ...reading, name: 'Something else' }, { ...reading, currency: 'EUR' }, { ...reading, url: 'https://third.example/x' }, null]) {
      const res = await confirm(item, wrong);
      expect(res.body).toMatchObject({ changed: false, check: { reading } });
      expect(storesOf(item)[0].url).toBe(OLD);
    }
    // Still held after each of those: no second read, and no longer for it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + PREVIEW_TTL_MS - 5000);
    await confirm(item, null);
    vi.setSystemTime(Date.now() + 10_000);
    await confirm(item, null);
    expect(reads()).toBe(2);
    vi.useRealTimers();
    _resetPreviewsForTests();
    await look(item);
    vi.mocked(extractPrice).mockClear();
    expect((await confirm(item, reading)).body.changed).toBe(true);
    expect(reads()).toBe(0);
    expect(history(item).at(-1)!.price).toBe(90);
  });

  it.each<[string, () => void]>([
    ['after more than ten minutes', () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + PREVIEW_TTL_MS + 1000); }],
    ['after a restart', () => _resetPreviewsForTests()],
  ])('%s it reads the page again: changes if it is the same, asks again if not', async (_, lose) => {
    const item = lamp();
    const { reading } = (await look(item)).body;
    lose();
    PAGES.set(NEW, { price: 95, name: 'Lamp, second edition' });
    const asked = await confirm(item, reading);
    expect(asked.body).toMatchObject({ changed: false, check: { reading: { price: 95 } } });
    expect(storesOf(item)[0].url).toBe(OLD);
    expect(reads()).toBe(2);
    _resetPreviewsForTests();
    expect((await confirm(item, asked.body.check.reading)).body.changed).toBe(true);
    expect(reads()).toBe(3);
    expect(storesOf(item)[0].last_price).toBe(95);
  });

  it('if the page cannot be read again, nothing changes', async () => {
    const item = lamp();
    const { reading } = (await look(item)).body;
    _resetPreviewsForTests();
    PAGES.delete(NEW);
    expect((await confirm(item, reading)).status).toBe(422);
    expect(storesOf(item)[0].url).toBe(OLD);
  });

  it('a check held for another store, item, label or user is not used', async () => {
    const admin = seedUser('ann@household.example');
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    const twin = lamp();
    const theirs = lamp({ owner: admin.id });
    const { reading } = (await look(item)).body;
    PAGES.set(NEW, { price: 80, name: 'Lamp, second edition' });
    expect((await confirm({ id: item.id, store: item.stores[1] }, reading)).body).toMatchObject({ changed: false, check: { reading: { price: 80 } } });
    expect((await confirm(twin, reading)).body.changed).toBe(false);
    expect((await confirm(item, reading, NEW, 'refurb')).body.changed).toBe(false);
    expect((await confirm(theirs, reading, NEW, 'new', admin.cookie)).body.changed).toBe(false);
  });

  it('an out-of-stock page: no price is made up, and coming back in stock is news', async () => {
    const item = lamp();
    PAGES.set(NEW, { soldOut: true });
    const res = await look(item);
    expect(res.body.reading.price).toBeNull();
    const [store] = await change(item);
    expect(store).toMatchObject({ last_price: null, availability: 'out_of_stock' });
    // It has been read, so it isn't waiting for a first check.
    const listed = await request(app).get(`/api/trackers/${item.id}/urls`).set('Cookie', cookie);
    expect(listed.body[0].new_link_waiting).toBe(false);
    PAGES.set(NEW, { price: 90 });
    await checkTrackerUrl(store.id);
    expect(await alerts()).toEqual([90]);
  });

  it('a label other than new on the only new store: said first, and the item keeps a price', async () => {
    const item = lamp({ target: 95 });
    const seen = await look(item, NEW, 'refurb');
    expect(seen.body).toMatchObject({ turns_on: true, counts: true, at_target: true });
    await change(item, NEW, 'refurb');
    expect(getTrackerById(item.id)).toMatchObject({ count_all_conditions: 1, last_price: 90 });
    expect(await alerts()).toEqual([]);
  });

  it('a label that does not count is said, and promises nothing about the target', async () => {
    const item = lamp({ target: 95, stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    expect((await look(item, NEW, 'refurb')).body).toMatchObject({ turns_on: false, counts: false, at_target: false });
  });
});

describe('something changed meanwhile', () => {
  it('the store was removed, or its link changed, in another tab', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    const { reading } = (await look(item)).body;
    removeStore(item.store, item.id);
    const res = await confirm(item, reading);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'changed', error: expect.stringContaining('nothing was changed now') });
    expect(storesOf(item).map(s => s.url)).toEqual(['https://third.example/lamp']);

    const other = lamp();
    const seen = (await look(other)).body.reading;
    PAGES.set('https://fifth.example/lamp', { price: 70 });
    await change(other, 'https://fifth.example/lamp');
    expect((await confirm(other, seen)).body.code).toBe('changed');
    expect(storesOf(other).map(s => s.url)).toEqual(['https://fifth.example/lamp']);
  });

  it.each([['with the check held', false], ['with it lost, so both read the page again', true]])('two confirms at once make one store, %s', async (_, lost) => {
    const item = lamp();
    const { reading } = (await look(item)).body;
    if (lost) _resetPreviewsForTests();
    const both = await Promise.all([confirm(item, reading), confirm(item, reading)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(storesOf(item).map(s => s.url)).toEqual([NEW]);
    expect(history(item)).toHaveLength(61);
  });

  it('the store was removed while the page was read again', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    const { reading } = (await look(item)).body;
    _resetPreviewsForTests();
    const page = vi.mocked(extractPrice).getMockImplementation()!;
    vi.mocked(extractPrice).mockImplementationOnce(async (...args) => { removeStore(item.store, item.id); return page(...args); });
    expect((await confirm(item, reading)).body.code).toBe('changed');
    expect(storesOf(item)).toHaveLength(1);
  });

  it('the page a short link leads to was added as a store in another tab', async () => {
    const item = lamp();
    PAGES.set(NEW, { price: 90, at: 'https://third.example/lamp' });
    const { reading } = (await look(item)).body;
    addTrackerUrl(item.id, 'https://third.example/lamp', 'new');
    const res = await confirm(item, reading);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_here');
    expect(storesOf(item).map(s => s.url)).toEqual([OLD, 'https://third.example/lamp']);
    expect(history(item)).toHaveLength(60);
  });

  it('a check of the old link still running saves nothing under the new one', async () => {
    const item = lamp();
    let finish!: () => void;
    vi.mocked(extractPrice).mockImplementationOnce(() => new Promise(r => {
      finish = () => r({ price: 5, currency: 'USD', strategy: 'json-ld', finalUrl: OLD, title: null } as never);
    }));
    const running = checkTrackerUrl(item.store);
    await change(item);
    finish();
    await running;
    expect(history(item).some(r => r.price === 5)).toBe(false);
    expect(getTrackerById(item.id)!.last_price).toBe(90);
    expect(await alerts()).toEqual([]);
  });
});

describe('a link that was on the item before', () => {
  it('A to B and back to A: one store, with its earlier prices, and no alert either way', async () => {
    const item = lamp({ target: 95 });
    getDb().prepare(`INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, channel, page_key) VALUES (?, ?, 94, 95, 'discord', 'shop.example/lamp')`)
      .run(item.id, item.store);
    const [b] = await change(item);
    PAGES.set(OLD, { price: 85 });
    const back = { id: item.id, store: b.id };
    expect((await look(back, OLD)).body).toMatchObject({ was_here: true, at_target: true });
    const [a, ...rest] = await change(back, OLD);
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ url: OLD, last_price: 85, position: 0 });
    const rows = history(item);
    expect(rows.filter(r => r.tracker_url_id === a.id)).toHaveLength(61);
    expect(rows.filter(r => r.tracker_url_id === null)).toEqual([{ price: 90, tracker_url_id: null, condition: 'new' }]);
    expect(getDb().prepare('SELECT tracker_url_id FROM notifications').pluck().all()).toEqual([a.id]);
    expect(await alerts()).toEqual([]);
  });

  it('its public page is its own again, and never moves to the other product', async () => {
    const item = lamp();
    const pages = () => getDb().prepare('SELECT normalized_url, tracker_id FROM public_product_slugs ORDER BY normalized_url').all();
    const slug = () => getDb().prepare(`SELECT slug FROM public_product_slugs WHERE normalized_url = 'shop.example/lamp'`).pluck().get();
    getDb().prepare(`UPDATE public_product_slugs SET product_title = 'Lamp'`).run();
    const before = slug();
    const [b] = await change(item);
    expect(pages()).toEqual([{ normalized_url: 'other.example/lamp-2', tracker_id: item.id }, { normalized_url: 'shop.example/lamp', tracker_id: null }]);
    PAGES.set(OLD, { price: 100 });
    await change({ id: item.id, store: b.id }, OLD);
    expect(pages()).toEqual([{ normalized_url: 'other.example/lamp-2', tracker_id: null }, { normalized_url: 'shop.example/lamp', tracker_id: item.id }]);
    expect(slug()).toBe(before);
  });

  it('under another label its old prices stay where they are', async () => {
    const item = lamp();
    const [b] = await change(item);
    PAGES.set(OLD, { price: 85 });
    expect((await look({ id: item.id, store: b.id }, OLD, 'refurb')).body.was_here).toBe(false);
  });

  it('if saving its first price fails, its earlier prices are still there', async () => {
    const item = lamp();
    const [b] = await change(item);
    PAGES.set(OLD, { price: 85 });
    const { reading } = (await look({ id: item.id, store: b.id }, OLD)).body;
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE UPDATE ON tracker_urls WHEN NEW.last_price = 85
      BEGIN SELECT RAISE(ABORT, 'database is locked (made-up)'); END;`);
    expect((await confirm({ id: item.id, store: b.id }, reading, OLD)).body.changed).toBe(true);
    const [a] = storesOf(item);
    expect(a).toMatchObject({ url: OLD, last_price: null, last_checked_at: null, last_error: null, consecutive_failures: 0 });
    expect(history(item).filter(r => r.tracker_url_id === a.id)).toHaveLength(60);
    // Read on the next tick, and still nothing is sent for it.
    getDb().exec('DROP TRIGGER made_up_failure');
    await checkTrackerUrl(a.id);
    expect(storesOf(item)[0].last_price).toBe(85);
    expect(await alerts()).toEqual([]);
  });
});

describe('the price history carries on', () => {
  const B = 'https://b.example/lamp', C = 'https://c.example/lamp';
  /** The prices that count for the item. Each link has its own price here. */
  const counting = (item: { id: number }) => getDb().prepare(
    `SELECT DISTINCT price FROM price_history p WHERE tracker_id = ? AND ${readingCountsSql('p')} ORDER BY price`,
  ).pluck().all(item.id);
  const get = async (path: string) => (await request(app).get(`/api/trackers${path}`).set('Cookie', cookie)).body;
  /** The item once its store's link has been changed to each of these in turn. */
  async function through(item: { id: number; store: number }, ...urls: string[]) {
    let at = item;
    for (const url of urls) {
      const position = storesOf(at).find(s => s.id === at.store)!.position;
      const stores = await change(at, url);
      at = { id: item.id, store: stores.find(s => s.position === position)!.id };
    }
    return at;
  }
  beforeEach(() => {
    PAGES.set(OLD, { price: 100 });
    PAGES.set(B, { price: 90 });
    PAGES.set(C, { price: 80 });
  });

  it('on the page, its figures, the card and the weekly email; and a wrong change undone leaves no trace in them', async () => {
    const item = lamp();
    PAGES.set(B, { price: 5 }); // another product
    const at = await through(item, B);
    const figures = async () => ({
      all: (await get(`/${item.id}/stats`)).windows.all,
      low: (await get('/stats'))[item.id].min_price,
      card: new Set((await get('/sparklines'))[item.id]),
      drops: gatherDigestData(userId, Date.now()).drops.map(d => [d.from, d.to]),
    });
    expect(await figures()).toMatchObject({ all: { min: 5, max: 100 }, low: 5, card: new Set([100, 5]), drops: [[100, 5]] });
    const chart = await get(`/${item.id}/prices`);
    expect(chart).toHaveLength(61);
    expect(chart[0]).toMatchObject({ price: 100, seller_url: null, replaced_by_url: B, page_key: 'shop.example/lamp', condition: 'new' });
    expect(chart[60]).toMatchObject({ price: 5, seller_url: B, replaced_by_url: null });

    expect((await look(at, OLD)).body).toMatchObject({ was_here: true, goes_back: true });
    await through(at, OLD);
    expect(await figures()).toMatchObject({ all: { min: 100, max: 100 }, low: 100, card: new Set([100]), drops: [] });
    expect((await get(`/${item.id}/prices`)).filter((p: { seller_url: string | null; replaced_by_url: string | null }) => p.seller_url ?? p.replaced_by_url)).toHaveLength(61);
  });

  it.each<[string, string[], number[]]>([
    ['A to B', [B], [90, 100]],
    ['A to B to C', [B, C], [80, 90, 100]],
    ['and back to B', [B, C, B], [90, 100]],
    ['and back to A', [B, C, OLD], [100]],
    ['back to B, then to A', [B, C, B, OLD], [100]],
    ['back to A, then to B again', [B, C, OLD, B], [90, 100]],
    ['back to A, to B again, on to C and back to A', [B, OLD, B, C, OLD], [100]],
    ['there and back three times, ending on B', [B, OLD, B, OLD, B], [90, 100]],
  ])('%s: which prices count', async (_, urls, prices) => {
    const item = lamp();
    const at = await through(item, ...urls);
    expect(counting(item)).toEqual(prices);
    expect(storesOf(item)).toHaveLength(1);
    // Everything ever read is still there.
    expect(history(item)).toHaveLength(60 + urls.length);
    // Each link that was changed is written down once, with the store there is now or none.
    const links = getDb().prepare('SELECT url, store_id FROM replaced_links').all() as { url: string; store_id: number | null }[];
    expect(new Set(links.map(l => l.url)).size).toBe(links.length);
    expect(links.every(l => l.url !== storesOf(item)[0].url && (l.store_id === null || l.store_id === at.store))).toBe(true);
    // A reading of a store that is there goes by that store alone.
    expect(getDb().prepare('SELECT COUNT(*) FROM price_history WHERE tracker_url_id IS NOT NULL AND (replaced_link IS NOT NULL OR condition IS NOT NULL)').pluck().get()).toBe(0);
  });

  it('the store removed later: the prices of its earlier links go with it', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    getDb().prepare('UPDATE price_history SET price = 70 WHERE tracker_url_id = ?').run(item.stores[1]);
    const at = await through(item, B, C);
    expect(counting(item)).toEqual([70, 80, 90, 100]);
    removeStore(at.store, item.id);
    expect(counting(item)).toEqual([70]);
    expect(getDb().prepare('SELECT COUNT(*) FROM price_history WHERE replaced_link IS NOT NULL').pluck().get()).toBe(0);
    expect(getDb().prepare('SELECT COUNT(*) FROM replaced_links').pluck().get()).toBe(0);
    // Read, as any removed store's.
    expect(history(item)).toHaveLength(122);
  });

  it('back to A, then to B again: the prices B had come back once', async () => {
    const item = lamp();
    PAGES.set(B, { price: 90 });
    const at = await through(item, B);
    PAGES.set(B, { price: 88 });
    await checkTrackerUrl(at.store);
    const again = await through(at, OLD, B);
    expect(history(item).filter(r => r.tracker_url_id === again.store).map(r => r.price)).toEqual([90, 88, 88]);
    expect(counting(item)).toEqual([88, 90, 100]);
    expect(getDb().prepare('SELECT url FROM replaced_links').pluck().all()).toEqual([OLD]);
  });

  describe('a wrong link is undone, however the pages are addressed', () => {
    const WRONG = 'https://wrong.example/other-thing';
    beforeEach(() => { PAGES.set(WRONG, { price: 5 }); });
    /** Change to the wrong link and back to `home`. */
    async function undo(at: { id: number; store: number }, home: string) {
      const wrong = await through(at, WRONG);
      expect(counting(at)).toContain(5);
      expect((await look(wrong, home)).body.goes_back).toBe(true);
      return through(wrong, home);
    }

    it('the right link had no price yet', async () => {
      const t = createTracker({ name: 'My lamp', url: OLD, user_id: userId, condition: 'new' });
      const item = { id: t.id, store: storesOf(t)[0].id };
      PAGES.set(OLD, { soldOut: true });
      const at = await undo(item, OLD);
      expect(counting(item)).toEqual([]);
      PAGES.set(OLD, { price: 100 });
      await checkTrackerUrl(at.store);
      expect(counting(item)).toEqual([100]);
    });

    it('nor had the second of three', async () => {
      const item = lamp();
      PAGES.set(B, { soldOut: true });
      await undo(await through(item, B), B);
      expect(counting(item)).toEqual([100]);
    });

    it('its page could not be named', async () => {
      const item = lamp();
      PAGES.set(B, { price: 90, readOnUrl: null });
      const at = await undo(await through(item, B), B);
      expect(counting(item)).toEqual([90, 100]);
      expect(history(item).filter(r => r.tracker_url_id === at.store)).toHaveLength(2);
    });

    it('it leads to another address than before', async () => {
      const item = lamp();
      getDb().prepare(`UPDATE price_history SET page_key = 'shop.example/products/lamp-1'`).run();
      PAGES.set(OLD, { price: 100, at: 'https://shop.example/products/lamp-2' });
      await undo(item, OLD);
      expect(counting(item)).toEqual([100]);
    });

    it('both came to lead to one page: only the right link\'s own prices come back', async () => {
      const item = lamp();
      PAGES.set(WRONG, { price: 5, at: 'https://shop.example/all-lamps' });
      PAGES.set(OLD, { price: 100, at: 'https://shop.example/all-lamps' });
      const wrong = await through(item, WRONG, B);
      const wrongAgain = await through(wrong, WRONG); // back to it: B is undone
      expect(counting(item)).toEqual([5, 100]);
      const c = await through(wrongAgain, C);
      getDb().prepare('UPDATE replaced_links SET store_id = NULL WHERE url = ?').run(WRONG);
      await through(c, OLD);
      expect(counting(item)).toEqual([100]);
    });

    it('a link that only leads to the wrong one does not bring its prices back', async () => {
      const item = lamp();
      const at = await undo(item, OLD);
      const SHORT = 'https://short.example/x';
      PAGES.set(SHORT, { price: 95, at: WRONG });
      expect((await look(at, SHORT)).body.was_here).toBe(false);
      await through(at, SHORT);
      expect(counting(item)).toEqual([95, 100]);
    });

    it('the way back is open whatever the currency of the wrong link', async () => {
      const item = lamp({ stores: [['https://amzn.eu/d/madeup1', 'new']] });
      const at = await through(item, WRONG);
      PAGES.set('https://amzn.eu/d/madeup1', { price: 80, at: 'https://www.amazon.de/dp/B0MADEUP01' });
      expect((await look(at, 'https://amzn.eu/d/madeup1')).body).toMatchObject({ goes_back: true, reading: { currency: 'EUR' } });
    });

    it('what a purchase saved is never measured from its price, wherever it was bought', async () => {
      const t = createTracker({ name: 'My lamp', url: OLD, user_id: userId, condition: 'new' });
      const refurb = addTrackerUrl(t.id, 'https://third.example/lamp', 'refurb').id;
      PAGES.set(OLD, { price: 100 });
      await undo({ id: t.id, store: storesOf(t)[0].id }, OLD);
      expect(createPurchase(t.id, { purchase_price: 60, tracker_url_id: refurb }, { keep_watching: true }).first_price).toBe(100);
    });

    it('it was read on two addresses, and some reads had none: every one of its prices counts again', async () => {
      const item = lamp();
      getDb().prepare(`UPDATE price_history SET page_key = CASE id % 3 WHEN 0 THEN '' WHEN 1 THEN 'shop.example/lamp-blue' ELSE page_key END`).run();
      const at = await undo(item, OLD);
      expect(history(item).filter(r => r.tracker_url_id === at.store)).toHaveLength(61);
      expect(counting(item)).toEqual([100]);
    });

    it('a price from the wrong link holds back no record-low alert and no verdict', async () => {
      const item = lamp();
      const at = await undo(item, OLD);
      expect(Math.min(...getDailyMinHistoryForTracker(item.id).map(d => d.price))).toBe(100);
      expect(getRecentSuccessfulPricesForTracker(item.id, 0).every(o => o.price === 100)).toBe(true);
      await checkTrackerUrl(at.store);
      PAGES.set(OLD, { price: 60 });
      await checkTrackerUrl(at.store);
      await waitForBackgroundAlerts();
      expect(vi.mocked(sendDiscordPriceAlert).mock.calls.map(c => [c[1], (c[6] as { tier: string } | null)?.tier])).toEqual([[60, 'low_90d']]);
    });

    it('removed instead of changed back: the right link\'s prices stop counting with it, and come back with that link', async () => {
      const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
      getDb().prepare('UPDATE price_history SET price = 70 WHERE tracker_url_id = ?').run(item.stores[1]);
      const wrong = await through(item, WRONG);
      removeStore(wrong.store, item.id);
      expect(counting(item)).toEqual([70]);
      // Not undone, so it is any removed store: its price was seen.
      expect(Math.min(...getDailyMinHistoryForTracker(item.id).map(d => d.price))).toBe(5);
      const other = { id: item.id, store: item.stores[1] };
      expect((await look(other, OLD)).body).toMatchObject({ was_here: true, goes_back: false });
      await through(other, OLD);
      expect(counting(item)).toEqual([70, 100]);
    });
  });

  describe('which earlier link it goes back to', () => {
    const links = () => getDb().prepare('SELECT url, condition, store_id IS NOT NULL AS counts FROM replaced_links ORDER BY id').all();

    it('the full link of an earlier short one is that link', async () => {
      const item = lamp();
      PAGES.set(B, { price: 90, at: 'https://shop.example/lamp-3' });
      PAGES.set('https://shop.example/lamp-3', { price: 90 });
      const at = await through(item, B, C, 'https://shop.example/lamp-3');
      expect(history(item).filter(r => r.tracker_url_id === at.store).map(r => r.price)).toEqual([90, 90]);
      expect(links()).toEqual([{ url: OLD, condition: 'new', counts: 1 }, { url: C, condition: 'new', counts: 0 }]);
    });

    it('its own address goes before a later link that came to lead there', async () => {
      const item = lamp();
      const at = await through(item, B);
      getDb().prepare(`UPDATE tracker_urls SET page_key = 'shop.example/lamp' WHERE id = ?`).run(at.store);
      await through(await through(at, C), OLD);
      expect(links()).toEqual([{ url: B, condition: 'new', counts: 0 }, { url: C, condition: 'new', counts: 0 }]);
    });

    it('with the same label, when it was here under two; and the latest, when it was here twice', async () => {
      const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
      const at = await through(item, B);
      const [refurb] = await change(at, OLD, 'refurb');
      const c = await through({ id: item.id, store: refurb.id }, C);
      const kept = links();
      expect(kept).toEqual([
        { url: OLD, condition: 'new', counts: 1 }, { url: B, condition: 'new', counts: 0 }, { url: OLD, condition: 'refurb', counts: 1 },
      ]);
      await through(c, OLD); // new
      expect(links()).toEqual([
        { url: B, condition: 'new', counts: 0 }, { url: OLD, condition: 'refurb', counts: 0 }, { url: C, condition: 'new', counts: 0 },
      ]);

      const twice = lamp();
      getDb().prepare('DELETE FROM replaced_links').run();
      const [open] = await change(await through(twice, B), OLD, 'open_box');
      getDb().prepare(`UPDATE tracker_urls SET condition = 'new' WHERE id = ?`).run(open.id); // its label corrected
      await through({ id: twice.id, store: open.id }, C, OLD);
      expect(links()).toEqual([
        { url: OLD, condition: 'new', counts: 1 }, { url: B, condition: 'new', counts: 0 }, { url: C, condition: 'new', counts: 0 },
      ]);
    });
  });

  it('the old address is in no answer about the item, its owner\'s or a public one, and goes with the item', async () => {
    const item = lamp();
    const SECRET = 'https://shop.example/lamp?made-up-token=1234';
    getDb().prepare('UPDATE tracker_urls SET url = ? WHERE id = ?').run(SECRET, item.store);
    await through(item, B);
    expect(getDb().prepare('SELECT url FROM replaced_links').pluck().all()).toEqual([SECRET]);
    for (const path of [`/${item.id}`, `/${item.id}/urls`, `/${item.id}/prices`, `/${item.id}/stats`, '', '/stats', '/sparklines']) {
      expect(JSON.stringify(await get(path)), path).not.toContain('made-up-token');
    }
    getDb().prepare('DELETE FROM trackers WHERE id = ?').run(item.id);
    expect(getDb().prepare('SELECT COUNT(*) FROM replaced_links').pluck().get()).toBe(0);
  });

  it('a new store never gets an earlier one\'s id, so never its prices', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    const at = await through(item, B);
    removeStore(at.store, item.id);
    const next = addTrackerUrl(item.id, 'https://fourth.example/lamp', 'new');
    expect(next.id).toBeGreaterThan(at.store);
    expect(getDb().prepare('SELECT (SELECT COUNT(*) FROM price_history WHERE tracker_url_id = @id) + (SELECT COUNT(*) FROM replaced_links WHERE store_id = @id)').pluck().get({ id: next.id })).toBe(0);
    expect(() => getDb().prepare('UPDATE price_history SET replaced_link = 999999').run()).toThrow(/FOREIGN KEY/);
  });

  it('with another store on the item: only the changed one\'s prices move, there and back', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    const others = () => getDb().prepare('SELECT * FROM price_history WHERE tracker_url_id = ?').all(item.stores[1]);
    const before = others();
    const at = await through(item, B);
    expect(others()).toEqual(before);
    await through(at, OLD);
    expect(others()).toEqual(before);
    expect(before).toHaveLength(60);
  });

  it('a page from another store\'s past stays in that past', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    getDb().prepare(`INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, channel, page_key) VALUES (?, ?, 94, 95, 'discord', 'shop.example/lamp')`)
      .run(item.id, item.store);
    const first = await through(item, B);
    const second = { id: item.id, store: item.stores[1] };
    expect((await look(second, OLD)).body).toMatchObject({ was_here: false, goes_back: false });
    const now = await through(second, OLD);
    const under = (id: number) => getDb().prepare('SELECT COUNT(*) FROM price_history h JOIN replaced_links l ON l.id = h.replaced_link WHERE l.store_id = ?').pluck().get(id);
    expect([under(first.store), under(now.store)]).toEqual([60, 60]);
    expect(getDb().prepare('SELECT tracker_url_id FROM notifications').pluck().all()).toEqual([null]);
  });

  it('two stores that both had a page: going back takes the one\'s own prices, and no alert that may be the other\'s', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    getDb().prepare(`INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, channel, page_key) VALUES (?, ?, 94, 95, 'discord', 'shop.example/lamp')`)
      .run(item.id, item.store);
    const first = await through(item, B);
    const second = await through({ id: item.id, store: item.stores[1] }, OLD, C, OLD);
    expect(getDb().prepare('SELECT COUNT(*) FROM price_history h JOIN replaced_links l ON l.id = h.replaced_link WHERE l.store_id = ?').pluck().get(first.store)).toBe(60);
    expect(history(item).filter(r => r.tracker_url_id === second.store)).toHaveLength(2);
    expect(getDb().prepare('SELECT tracker_url_id FROM notifications').pluck().all()).toEqual([null]);
  });

  it('each price keeps the label it was read under, whatever the new link\'s is', async () => {
    const item = lamp({ stores: [[OLD, 'refurb'], ['https://third.example/lamp', 'new']] });
    getDb().prepare('UPDATE price_history SET price = 70 WHERE tracker_url_id = ?').run(item.stores[1]);
    setCountAllConditions(item.id, false);
    expect(counting(item)).toEqual([70]);
    const [b] = await change(item, B, 'new');
    expect(counting(item)).toEqual([70, 90]); // not the refurbished $100
    const [c] = await change({ id: item.id, store: b.id }, C, 'refurb');
    expect(counting(item)).toEqual([70, 90]); // still the new $90, not the refurbished $80
    // The new store's label corrected later: only what was read there follows.
    getDb().prepare(`UPDATE tracker_urls SET condition = 'new' WHERE id = ?`).run(c.id);
    expect(counting(item)).toEqual([70, 80, 90]);
    setCountAllConditions(item.id, true);
    expect(counting(item)).toEqual([70, 80, 90, 100]);
  });

  it('back to an earlier link under another label: undone all the same, and the old prices keep theirs', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    getDb().prepare('UPDATE price_history SET price = 70 WHERE tracker_url_id = ?').run(item.stores[1]);
    const at = await through(item, B);
    expect((await look(at, OLD, 'refurb')).body).toMatchObject({ was_here: false, goes_back: true });
    PAGES.set(OLD, { price: 60 });
    await change(at, OLD, 'refurb');
    expect(counting(item)).toEqual([70, 100]);
  });

  it('the link and the marking change together or not at all', async () => {
    const item = lamp();
    const { reading } = (await look(item, B)).body;
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE UPDATE OF replaced_link ON price_history
      BEGIN SELECT RAISE(ABORT, 'made-up'); END;`);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await confirm(item, reading, B)).status).toBe(500);
    expect(storesOf(item).map(s => [s.id, s.url])).toEqual([[item.store, OLD]]);
    expect(history(item).every(r => r.tracker_url_id === item.store)).toBe(true);
  });

  it('the public page of the old link shows nothing of it, as when a store is removed', async () => {
    const item = lamp();
    expect(getStatsForNormalizedUrl('shop.example/lamp').sample_count).toBe(60);
    await through(item, B);
    expect(getStatsForNormalizedUrl('shop.example/lamp').sample_count).toBe(0);
    expect(getStatsForNormalizedUrl('b.example/lamp').sample_count).toBe(1);
  });

  it('a store that is simply removed still takes its prices along, on the card too', async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://third.example/lamp', 'new']] });
    getDb().prepare('UPDATE price_history SET price = 70 WHERE tracker_url_id = ?').run(item.stores[1]);
    removeStore(item.stores[1], item.id);
    expect(counting(item)).toEqual([100]);
    expect(new Set((await get('/sparklines'))[item.id])).toEqual(new Set([100]));
    expect(new Set(getDailyLows([item.id]).get(item.id)!.map(d => d.price))).toEqual(new Set([100]));
    // A record low is still against everything seen: a removal makes no price
    // news. Nor does it change how sure a verdict is (which channels get an alert).
    expect(new Set(getDailyMinHistoryForTracker(item.id).map(d => d.price))).toEqual(new Set([70]));
    expect(new Set(getRecentSuccessfulPricesForTracker(item.id, 0).map(o => o.price))).toEqual(new Set([70, 100]));
  });
});

describe('alerts after the change', () => {
  it.each([['with a target', 95], ['without a target', null]])('the price it started with is never news, a lower one is (%s)', async (_, target) => {
    const item = lamp({ target });
    expect((await look(item)).body.at_target).toBe(target !== null);
    const [store] = await change(item);
    await checkTrackerUrl(store.id);
    await checkTrackerUrl(store.id, true); // by hand too
    expect(await alerts()).toEqual([]);
    PAGES.set(NEW, { price: 80, name: 'Lamp, second edition' });
    await checkTrackerUrl(store.id);
    expect(await alerts()).toEqual([80]);
  });

  it('a failure after the change counts as usual', async () => {
    const item = lamp();
    const [store] = await change(item);
    PAGES.delete(NEW);
    await checkTrackerUrl(store.id);
    expect(storesOf(item)[0]).toMatchObject({ consecutive_failures: 1, status: 'dormant' });
    expect(sendDiscordErrorAlert).toHaveBeenCalledTimes(1);
  });

  it('a project the change brings to its target stays quiet until it is lower still', async () => {
    const item = lamp();
    const project = createProject({ user_id: userId, name: 'Desk', target_total: 95 });
    addProjectTracker({ project_id: project, tracker_id: item.id });
    const [store] = await change(item);
    await checkTrackerUrl(store.id);
    await alerts();
    expect(sendDiscordBasketAlert).not.toHaveBeenCalled();
    expect(getProjectById(project)!.quiet_total).toBe(90);
    PAGES.set(NEW, { price: 80, name: 'Lamp, second edition' });
    await checkTrackerUrl(store.id);
    await alerts();
    expect(sendDiscordBasketAlert).toHaveBeenCalledTimes(1);
  });

  it.each([['not approved: cancelled', false, 'canceled'], ['approved: left alone', true, 'approved']])('an open purchase link, %s', async (_, approved, status) => {
    const item = lamp({ target: 95, stores: [['https://www.amazon.com/dp/B0MADEUP01', 'new']] });
    getDb().prepare('UPDATE trackers SET buy_armed = 1 WHERE id = ?').run(item.id);
    const intent = createIntent({
      tracker_id: item.id, tracker_url_id: item.store, asin: 'B0MADEUP01', price_at_arm: 94, threshold_at_arm: 95, quantity: 1, expires_at: '2099-01-01 00:00:00',
    });
    if (approved) approveIntent(intent.id);
    const url = 'https://www.amazon.com/dp/B0MADEUP02';
    PAGES.set(url, { price: 90 });
    const [store] = await change(item, url);
    await checkTrackerUrl(store.id);
    expect(getDb().prepare('SELECT status FROM purchase_intents').pluck().all()).toEqual([status]);
  });

  it("another store's open purchase link is left alone", async () => {
    const item = lamp({ stores: [[OLD, 'new'], ['https://www.amazon.com/dp/B0MADEUP01', 'new']] });
    createIntent({
      tracker_id: item.id, tracker_url_id: item.stores[1], asin: 'B0MADEUP01', price_at_arm: 94, threshold_at_arm: 95, quantity: 1, expires_at: '2099-01-01 00:00:00',
    });
    await change(item);
    expect(getDb().prepare('SELECT status FROM purchase_intents').pluck().get()).toBe('armed');
  });
});

describe('a store the patient browser reads', () => {
  const BOX = 'https://www.homedepot.com/p/made-up-lamp/100000001';
  const ENV = { BROWSER_BOX_ENABLED: 'true', BROWSER_BOX_TOKEN_SHA256: createHash('sha256').update('made-up').digest('hex'), BROWSER_BOX_HOSTS: 'homedepot.com' };
  let admin: { id: number; cookie: string };
  beforeEach(() => {
    Object.assign(process.env, ENV);
    admin = seedUser('ann@household.example', 'admin');
    setSetting('discord_webhook_url', 'https://discord.example/api/webhooks/made-up', admin.id);
  });
  afterEach(() => { for (const k of Object.keys(ENV)) delete process.env[k]; });

  it('is added next to the old link, which stays; it waits for its first check, and that price is not news', async () => {
    const item = lamp({ owner: admin.id, target: 95 });
    expect((await look(item, BOX, 'new', admin.cookie)).body).toMatchObject({ reading: null, at_target: false });
    const res = await confirm(item, null, BOX, 'new', admin.cookie);
    expect(res.body).toMatchObject({ changed: true, added: true });
    expect(res.body.stores.map((s: { url: string; new_link_waiting: boolean }) => s.new_link_waiting)).toEqual([false, true]);
    expect(reads()).toBe(0);
    const [old, added] = storesOf(item);
    expect(old.id).toBe(item.store);
    expect(getTrackerById(item.id)!.url).toBe(OLD);

    // A second confirm adds no second store.
    expect((await confirm(item, null, BOX, 'new', admin.cookie)).body.code).toBe('already_here');
    expect(storesOf(item)).toHaveLength(2);

    await checkTrackerUrl(added.id, false, async () => ({ price: 90, currency: 'USD', strategy: 'json-ld', finalUrl: BOX, title: 'Lamp' }));
    expect(await alerts()).toEqual([]);
    const listed = await request(app).get(`/api/trackers/${item.id}/urls`).set('Cookie', admin.cookie);
    expect(listed.body[1]).toMatchObject({ last_price: 90, new_link_waiting: false });
  });

  it("isn't used for an item another app added: the server reads the page", async () => {
    process.env.BROWSER_BOX_HOSTS = new URL(NEW).hostname;
    const item = lamp({ owner: admin.id });
    expect((await look(item, NEW, 'new', admin.cookie)).body.reading).toBeNull();
    expect(reads()).toBe(0);
    const key = createAppKey(admin.id, 'Helper');
    if (!key.ok) throw new Error('no key');
    getDb().prepare('UPDATE trackers SET app_key_id = ? WHERE id = ?').run(key.summary.id, item.id);
    expect((await look(item, NEW, 'new', admin.cookie)).body.reading).toMatchObject({ price: 90 });
    expect(reads()).toBe(1);
  });

  it('"Change it back" to one puts it straight back in its place, with its prices, and the wrong one\'s stop counting', async () => {
    const item = lamp({ owner: admin.id, stores: [[BOX, 'new'], ['https://third.example/lamp', 'new']] });
    const [wrong] = await change(item, NEW, 'new', admin.cookie);
    const at = { id: item.id, store: wrong.id };
    expect((await look(at, BOX, 'new', admin.cookie)).body).toMatchObject({ reading: null, goes_back: true });
    const res = await confirm(at, null, BOX, 'new', admin.cookie);
    expect(res.body).toMatchObject({ changed: true, added: false });
    expect(res.body.stores.map((s: { url: string; new_link_waiting: boolean }) => [s.url, s.new_link_waiting]))
      .toEqual([[expect.stringContaining('homedepot.com/p/made-up-lamp/100000001'), true], ['https://third.example/lamp', false]]);
    const [back] = storesOf(item);
    expect(history(item).filter(r => r.tracker_url_id === back.id)).toHaveLength(60);
    expect(getDb().prepare(`SELECT COUNT(*) FROM price_history p WHERE price = 90 AND ${readingCountsSql('p')}`).pluck().get()).toBe(0);
    await checkTrackerUrl(back.id, false, async () => ({ price: 85, currency: 'USD', strategy: 'json-ld', finalUrl: BOX, title: 'Lamp' }));
    expect(await alerts()).toEqual([]);
  });

  it('no longer waits once its first check found it out of stock', async () => {
    const item = lamp({ owner: admin.id });
    await confirm(item, null, BOX, 'new', admin.cookie);
    await checkTrackerUrl(storesOf(item)[1].id, false, async () => ({ outOfStock: true, finalUrl: BOX, title: 'Lamp' }));
    const listed = await request(app).get(`/api/trackers/${item.id}/urls`).set('Cookie', admin.cookie);
    expect(listed.body[1]).toMatchObject({ availability: 'out_of_stock', new_link_waiting: false });
  });

  it('a claim to have seen a page there is asked again', async () => {
    const item = lamp({ owner: admin.id });
    const res = await confirm(item, { name: 'Lamp', price: 1, currency: 'USD', url: BOX }, BOX, 'new', admin.cookie);
    expect(res.body).toMatchObject({ changed: false, check: { reading: null } });
    expect(storesOf(item)).toHaveLength(1);
  });
});
