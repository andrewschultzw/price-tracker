import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'fs';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import cookieParser from 'cookie-parser';
import express from 'express';
import sharp from 'sharp';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The store's answer is a fake; everything from the check to the file and back is real.
vi.mock('./fetch.js', async original => ({ ...await original<object>(), fetchPicture: vi.fn() }));
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { _resetForTests as resetCrypto, initSettingsCrypto } from '../crypto/settings-crypto.js';
import { removeStore } from '../db/condition-changes.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { changeLink, isRefusal } from '../db/link-change.js';
import { picturesOf } from '../db/pictures.js';
import {
  addTrackerUrl, createTracker, generateOrGetWishlistShareToken, getTrackerUrlsForTracker, setTrackerWishlistFlag,
} from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { logger } from '../logger.js';
import { picturesRouter } from '../routes/pictures.js';
import publicProductsRoutes from '../routes/public-products.js';
import publicWishlistRoutes from '../routes/public-wishlist.js';
import trackerRoutes from '../routes/trackers.js';
import { checkTrackerUrl } from '../scheduler/cron.js';
import type { ScrapeOutcome } from '../scraper/extractor.js';
import { ScrapeError } from '../scraper/retry.js';
import { _resetShopifyPoolForTests, markShopifyHost, reportShopify429 } from '../scraper/shopify-pool.js';
import { fetchPicture } from './fetch.js';
import { PICTURE_LIMITS as L } from './limits.js';
import { _test, offerPicture, stopPictures, sweepPictures } from './queue.js';
import { _setPicturesDirForTests } from './storage.js';

// Made-up data only.
const LAMP = 'https://shop.example/lamp';
const OTHER = 'https://other.example/lamp';
const PIC = 'https://cdn.shop.example/lamp.png';
const DAY = 86_400_000;
const HOUR = 3_600_000;

let base: string;
let dir: string;
let png: Buffer;
let item: number;

const stores = () => getTrackerUrlsForTracker(item);
const files = () => readdirSync(dir).sort();
const shown = () => picturesOf([item]).get(item) ?? null;
const asked = () => vi.mocked(fetchPicture).mock.calls.map(c => c[0]);
const line = (store = stores()[0].id) =>
  getDb().prepare('SELECT file_id, failures, next_try_at FROM tracker_pictures WHERE store_id = ?').get(store) as
    { file_id: string | null; failures: number; next_try_at: string } | undefined;
const daysUntil = (iso: string) => Math.round((Date.parse(iso) - Date.now()) / DAY);

type Read = Partial<Extract<ScrapeOutcome, { price: number }>> & { soldOut?: boolean };
/** One check of a store that reads this, and the picture work after it. */
async function check(read: Read | Error = {}, store = stores()[0]): Promise<void> {
  await checkTrackerUrl(store.id, false, async () => {
    if (read instanceof Error) throw read;
    const { soldOut, ...rest } = read;
    const common = { finalUrl: store.url, title: 'Lamp', picture: { url: PIC, fromProduct: true }, ...rest };
    return (soldOut ? { outOfStock: true, ...common } : { price: 100, currency: 'USD', strategy: 'json-ld', ...common }) as ScrapeOutcome;
  });
  await _test.idle();
}

/** The next try is due. */
const due = () => getDb().prepare("UPDATE tracker_pictures SET next_try_at = '2000-01-01T00:00:00.000Z'").run();

beforeEach(async () => {
  vi.clearAllMocks();
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('dana@household.example', 'h', 'Dana', 'user', 1)").run();
  base = mkdtempSync(join(tmpdir(), 'pictures-'));
  dir = join(base, 'product-pictures');
  mkdirSync(dir);
  _setPicturesDirForTests(dir);
  _test.reset();
  _resetShopifyPoolForTests();
  png = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#c03020' } }).png().toBuffer();
  vi.mocked(fetchPicture).mockImplementation(async () => png);
  item = createTracker({ name: 'Lamp', url: LAMP, user_id: 1 }).id;
});
afterEach(async () => {
  await _test.idle();
  _setDbForTesting(null);
  resetCrypto();
  rmSync(base, { recursive: true, force: true });
});

describe('getting a picture', () => {
  it('a check that reads the price brings the picture, once', async () => {
    await check();
    expect(asked()).toEqual([PIC]);
    expect(files()).toEqual([`${shown()}.webp`]);
    await check();
    expect(asked()).toHaveLength(1);
    expect(daysUntil(line()!.next_try_at)).toBe(30);
  });

  it('is fetched again after 30 days, and the old one stays until the new one is there', async () => {
    await check();
    const first = shown();
    due();
    vi.mocked(fetchPicture).mockRejectedValueOnce(new Error('answered 503'));
    await check();
    expect(shown()).toBe(first);
    due();
    await check();
    expect(shown()).not.toBe(first);
    expect(files()).toEqual([`${shown()}.webp`]);
  });

  it('a failure costs the check nothing, and is tried again after 1, 7 and then every 30 days', async () => {
    vi.mocked(fetchPicture).mockRejectedValue(new Error('answered 404'));
    for (const days of [1, 7, 30, 30]) {
      await check();
      expect(daysUntil(line()!.next_try_at)).toBe(days);
      const before = asked().length;
      await check();
      expect(asked()).toHaveLength(before);
      due();
    }
    expect(stores()[0]).toMatchObject({ last_price: 100, consecutive_failures: 0, last_error: null });
    expect(files()).toEqual([]);
    vi.mocked(fetchPicture).mockImplementation(async () => png);
    await check();
    expect(line()).toMatchObject({ failures: 0, file_id: shown() });
  });

  it('something that is no picture is a failure like any other, logged without its address', async () => {
    vi.mocked(fetchPicture).mockResolvedValueOnce(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    await check({ picture: { url: `${PIC}?token=made-up-secret`, fromProduct: true } });
    expect(shown()).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: item, host: 'cdn.shop.example', reason: 'not a PNG, JPEG or WebP image' }), expect.any(String));
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('made-up-secret');
  });

  it('a lost file is fetched again', async () => {
    await check();
    rmSync(join(dir, `${shown()}.webp`));
    await check();
    expect(files()).toEqual([`${shown()}.webp`]);
  });

  it('one at a time over the whole app, with a gap between two, and the checks don\'t wait for it', async () => {
    _test.reset(40);
    let now = 0;
    let most = 0;
    const at: number[] = [];
    vi.mocked(fetchPicture).mockImplementation(async () => {
      at.push(Date.now());
      most = Math.max(most, ++now);
      await new Promise(r => setTimeout(r, 20));
      now--;
      return png;
    });
    const all = [1, 2, 3, 4].map(n => createTracker({ name: `Lamp ${n}`, url: `${LAMP}-${n}`, user_id: 1 }).id);
    for (const id of all) {
      const [s] = getTrackerUrlsForTracker(id);
      expect(offerPicture(s, PIC)).toBe(true);
      expect(offerPicture(s, PIC)).toBe(false); // already waiting
    }
    expect(picturesOf(all).size).toBe(0);
    await _test.idle();
    expect(picturesOf(all).size).toBe(4);
    expect(most).toBe(1);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(55);
  });

  it('one user can only have so many waiting; the next user\'s is taken', async () => {
    getDb().prepare("INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('robin@household.example', 'h', 'Robin', 'user', 1)").run();
    const offer = (n: number, user_id: number) =>
      offerPicture(getTrackerUrlsForTracker(createTracker({ name: `Lamp ${n}`, url: `${LAMP}-${n}`, user_id }).id)[0], PIC);
    const taken = Array.from({ length: L.maxWaitingPerUser + 2 }, (_, n) => offer(n, 1));
    expect(taken.filter(Boolean)).toHaveLength(L.maxWaitingPerUser);
    expect(offer(100, 2)).toBe(true);
    await _test.idle();
    expect(offer(101, 1)).toBe(true);
    await _test.idle();
    // And all users together.
    vi.mocked(fetchPicture).mockRejectedValue(new Error('answered 404'));
    let taken2 = 0;
    for (let u = 3; u < 15; u++) {
      getDb().prepare("INSERT INTO users (id, email, password_hash, display_name, role, is_active) VALUES (?, ?, 'h', 'Sam', 'user', 1)").run(u, `sam${u}@household.example`);
      for (let n = 0; n < L.maxWaitingPerUser; n++) if (offer(u * 1000 + n, u)) taken2++;
    }
    expect(taken2).toBe(L.maxWaiting);
  });

  it('leaves a Shopify store alone while Shopify asks us to slow down', async () => {
    markShopifyHost('shop.example');
    reportShopify429('60');
    await check();
    expect(asked()).toEqual([]);
    expect(line()).toBeUndefined();
  });

  it('stopping the app ends it, and counts as nobody\'s failure', async () => {
    vi.mocked(fetchPicture).mockImplementation((_a, stop) => new Promise((_r, reject) => stop!.addEventListener('abort', () => reject(stop!.reason))));
    offerPicture(stores()[0], PIC);
    await vi.waitFor(() => expect(asked()).toHaveLength(1));
    await stopPictures();
    expect(line()).toBeUndefined();
    expect(offerPicture(stores()[0], PIC)).toBe(false);
  });
});

describe('only a page that is surely the product\'s gives one', () => {
  const none = async (read: Read | Error, store = stores()[0]) => {
    await check(read, store);
    expect(asked()).toEqual([]);
  };
  const history = (price: number, n = 6, key = 'shop.example/lamp') => {
    for (let i = n; i >= 1; i--) {
      getDb().prepare("INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, page_key, scraped_at) VALUES (?, ?, ?, 'USD', 'json-ld', ?, datetime('now', ?))")
        .run(item, stores()[0].id, price, key, `-${i} days`);
    }
  };

  it('not one that failed', () => none(new ScrapeError('HTTP 404', false, 404)));

  it('not a price that is held', async () => {
    history(100);
    await none({ price: 40, strategy: 'regex' });
    expect(getDb().prepare('SELECT source FROM price_history ORDER BY id DESC LIMIT 1').pluck().get()).toBe('regex-held');
  });

  it('not a price that waits to be confirmed, nor one so low that it would', async () => {
    history(100);
    await none({ price: 30 }); // nobody asked to be told: no alert, still a doubtful price
    getDb().prepare('UPDATE trackers SET threshold_price = 50 WHERE id = ?').run(item);
    getDb().prepare("INSERT INTO settings (user_id, key, value) VALUES (1, 'ntfy_url', 'https://ntfy.example/dana')").run();
    await none({ price: 30 });
    await check({ price: 99 });
    expect(asked()).toHaveLength(1);
  });

  it('not a page a script moved on, or one that can\'t be named', async () => {
    await none({ readOnUrl: 'https://shop.example/other' });
    await none({ readOnUrl: null });
  });

  it('not another product the link is sent on to', async () => {
    history(100);
    await none({ finalUrl: 'https://shop.example/lamp-2027' });
    await none({ finalUrl: 'https://shop.example/lamp-2027' }); // nor the time after
    await none({ finalUrl: 'https://shop.example/lamp-2027', soldOut: true });
  });

  it('but a link that has always led to the same other address is fine', async () => {
    await check({ finalUrl: 'https://shop.example/p/77-lamp' });
    expect(shown()).not.toBeNull();
  });

  it('sold out: only with the product\'s own data, on its own page', async () => {
    await none({ soldOut: true, picture: null });
    await none({ soldOut: true, picture: { url: PIC, fromProduct: false } });
    await none({ soldOut: true, finalUrl: 'https://shop.example/sorry' });
    await check({ soldOut: true });
    expect(shown()).not.toBeNull();
  });

  it('a page without a picture leaves things as they are', async () => {
    await none({ picture: undefined });
    expect(line()).toBeUndefined();
  });
});

describe('which store\'s, and when it goes', () => {
  const [FIRST, SECOND] = ['https://cdn.shop.example/first.png', 'https://cdn.shop.example/second.png'];
  const from = (url: string): Read => ({ picture: { url, fromProduct: true } });

  it('the first store\'s: another\'s only until the first has one', async () => {
    addTrackerUrl(item, OTHER);
    await check(from(SECOND), stores()[1]);
    const second = shown();
    expect(second).not.toBeNull();
    await check(from(FIRST));
    expect(shown()).not.toBe(second);
    expect(files()).toEqual([`${shown()}.webp`]);
    due();
    await check(from(SECOND), stores()[1]);
    expect(asked()).toEqual([SECOND, FIRST]);
  });

  it('a removed store takes its picture along at once, and the next store\'s is fetched at its next check', async () => {
    addTrackerUrl(item, OTHER);
    await check(from(SECOND), stores()[1]);
    await check(from(FIRST));
    removeStore(stores()[0].id, item);
    expect(shown()).toBeNull();
    await check(from(SECOND));
    expect(shown()).not.toBeNull();
    expect(asked()).toEqual([SECOND, FIRST, SECOND]);
  });

  it('so does a changed link, and going back to the old one fetches again', async () => {
    await check(from(FIRST));
    const first = shown();
    const put = (url: string) => {
      const done = changeLink(item, 1, stores()[0].id, { url, condition: 'new', read: { price: 90, currency: 'USD', strategy: 'json-ld', finalUrl: url, title: 'Lamp' } });
      expect(isRefusal(done)).toBe(false);
    };
    put(OTHER);
    expect(shown()).toBeNull();
    put(LAMP);
    expect(shown()).toBeNull();
    await check(from(FIRST));
    expect(shown()).not.toBeNull();
    expect(shown()).not.toBe(first);
    expect(asked()).toEqual([FIRST, FIRST]);
  });

  it('a link changed while its picture is fetched gets none from the old page', async () => {
    let arrive!: (b: Buffer) => void;
    vi.mocked(fetchPicture).mockImplementationOnce(() => new Promise(r => { arrive = r; }));
    offerPicture(stores()[0], FIRST);
    await vi.waitFor(() => expect(arrive).toBeDefined());
    changeLink(item, 1, stores()[0].id, { url: OTHER, condition: 'new', read: { price: 90, currency: 'USD', strategy: 'json-ld', finalUrl: OTHER, title: 'Lamp' } });
    arrive(png);
    await _test.idle();
    expect(shown()).toBeNull();
    expect(files()).toEqual([]);
    expect(getDb().prepare('SELECT COUNT(*) FROM tracker_pictures').pluck().get()).toBe(0);
  });
});

describe('the folder', () => {
  /** Something in the folder that was last written this long ago. */
  const put = (name: string, agoMs: number, where = dir) => {
    writeFileSync(join(where, name), 'x');
    utimesSync(join(where, name), new Date(Date.now() - agoMs), new Date(Date.now() - agoMs));
    return name;
  };
  const name = () => `${randomBytes(16).toString('hex')}.webp`;

  it('takes no new picture when it is full, says so once, and goes on when there is room', async () => {
    const big = put(name(), 0);
    truncateSync(join(dir, big), L.folderMaxBytes - L.outputMaxBytes + 1); // changes its time, too: just written
    await check();
    await check();
    expect(asked()).toEqual([]);
    expect(line()).toBeUndefined();
    expect(vi.mocked(logger.error).mock.calls.map(c => c[1])).toEqual(['pictures: the folder is full, no new pictures are fetched']);
    truncateSync(join(dir, big), L.folderMaxBytes - L.outputMaxBytes);
    await check();
    expect(shown()).toBeNull(); // not looked at again right away
    const later = Date.now() + L.fullPauseMs;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later);
    await check();
    clock.mockRestore();
    expect(shown()).not.toBeNull();
  });

  it('when it is full, what no item uses any more makes room at once', async () => {
    await check();
    const kept = `${shown()}.webp`;
    const gone = put(name(), 0);
    truncateSync(join(dir, gone), L.folderMaxBytes);
    utimesSync(join(dir, gone), new Date(Date.now() - 6 * 60_000), new Date(Date.now() - 6 * 60_000));
    utimesSync(join(dir, kept), new Date(0), new Date(0));
    const mug = createTracker({ name: 'Mug', url: 'https://shop.example/mug', user_id: 1 }).id;
    await check({}, getTrackerUrlsForTracker(mug)[0]);
    expect(files()).toEqual([kept, `${picturesOf([mug]).get(mug)}.webp`].sort());
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('is cleaned up nightly: only our own plain files that no item uses', async () => {
    await check();
    const kept = `${shown()}.webp`;
    utimesSync(join(dir, kept), new Date(0), new Date(0));
    const old = [put(name(), 2 * HOUR), put(`${name()}.tmp`, 2 * HOUR)];
    const notOurs = [put('notes.txt', 9 * DAY), put('ABC.webp', 9 * DAY), put(`x${name()}`, 9 * DAY)];
    const folder = name();
    mkdirSync(join(dir, folder));
    const outside = put('outside.webp', 9 * DAY, base);
    const link = name();
    symlinkSync(join(base, outside), join(dir, link));

    expect(sweepPictures(Date.now() + 2 * HOUR)).toBe(old.length);
    expect(files()).toEqual([kept, ...notOurs, folder, link].sort());
    expect(readdirSync(base)).toContain(outside);
  });

  it('never goes through a folder that is a link', async () => {
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(elsewhere);
    const precious = put(name(), 9 * DAY, elsewhere);
    rmSync(dir, { recursive: true });
    symlinkSync(elsewhere, dir);
    expect(() => sweepPictures()).toThrow('not a plain folder');
    expect(readdirSync(elsewhere)).toEqual([precious]);
  });

  it('leaves a file that was just saved and is in no list yet', () => {
    const fresh = put(name(), 59 * 60_000);
    const stale = put(name(), 61 * 60_000);
    expect(sweepPictures()).toBe(1);
    expect(files()).toEqual([fresh]);
    expect(files()).not.toContain(stale);
  });

  it('a clean-up while a picture is on its way does it no harm', async () => {
    let arrive!: (b: Buffer) => void;
    vi.mocked(fetchPicture).mockImplementationOnce(() => new Promise(r => { arrive = r; }));
    offerPicture(stores()[0], PIC);
    await vi.waitFor(() => expect(arrive).toBeDefined());
    sweepPictures();
    arrive(png);
    await vi.waitFor(() => expect(files()).toHaveLength(1));
    sweepPictures();
    await _test.idle();
    expect(files()).toEqual([`${shown()}.webp`]);
  });

  it('no folder yet is no trouble', async () => {
    rmSync(dir, { recursive: true });
    expect(sweepPictures()).toBe(0);
    await check();
    expect(shown()).not.toBeNull();
  });
});

describe('showing it', () => {
  let app: express.Express;
  beforeEach(() => {
    app = express();
    app.use(cookieParser());
    app.use('/api/pictures', picturesRouter);
    app.use('/api/trackers', authMiddleware, trackerRoutes);
    app.use('/api/public/wishlist', publicWishlistRoutes);
    app.use('/api/public', publicProductsRoutes);
    app.get('*', (_req, res) => { res.send('the app'); });
  });

  it('without signing in, as an inert WebP the browser keeps to itself', async () => {
    await check();
    const res = await request(app).get(`/api/pictures/${shown()}`);
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': 'image/webp', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex',
      'cache-control': 'private, max-age=2592000, immutable', 'content-security-policy': "default-src 'none'",
    });
    expect((await sharp(res.body as Buffer).metadata()).width).toBe(300);
    const conditional = await request(app).get(`/api/pictures/${shown()}`).set({ 'If-Match': '"x"', 'If-Unmodified-Since': new Date(0).toUTCString() });
    expect(conditional.status).toBe(200);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('one that never was, one that is gone and one whose file is lost look the same; there is no list', async () => {
    await check();
    const gone = shown()!;
    due();
    await check();
    // The file is still there, but the item is not.
    const deleted = createTracker({ name: 'Mug', url: 'https://shop.example/mug', user_id: 1 }).id;
    await check({}, getTrackerUrlsForTracker(deleted)[0]);
    const ofDeleted = picturesOf([deleted]).get(deleted)!;
    getDb().prepare('DELETE FROM trackers WHERE id = ?').run(deleted);
    expect(files()).toContain(`${ofDeleted}.webp`);
    const lost = shown()!;
    rmSync(join(dir, `${lost}.webp`));

    const answers = [];
    for (const id of ['0'.repeat(32), gone, ofDeleted, lost, '', `${lost}.webp`, '..%2F..%2Fprice-tracker.db', 'x', '%', '%E0%A4%A']) {
      const res = await request(app).get(`/api/pictures/${id}`);
      const { date: _date, ...headers } = res.headers;
      answers.push({ status: res.status, body: res.body, headers });
    }
    expect(answers[0]).toMatchObject({ status: 404, body: { error: 'Not found' } });
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect((await request(app).post(`/api/pictures/${lost}`)).status).toBe(404);
  });

  it('no page without signing in names it: not a shared wishlist, not the public pages', async () => {
    await check();
    setTrackerWishlistFlag(item, 1, true);
    const slug = getDb().prepare('SELECT slug FROM public_product_slugs').pluck().get() as string;
    for (const path of [`wishlist/${generateOrGetWishlistShareToken(1)}`, `products/${slug}`, 'deals']) {
      const res = await request(app).get(`/api/public/${path}`);
      expect([path, res.status]).toEqual([path, 200]);
      expect(res.text).not.toContain(shown());
      expect(res.text).not.toContain('picture');
    }
  });

  it('its owner\'s views name it', async () => {
    const cookie = `access_token=${sessionToken({ userId: 1, email: 'dana@household.example', role: 'user' })}`;
    const get = async (path: string) => (await request(app).get(`/api/trackers${path}`).set('Cookie', cookie)).body;
    expect((await get(`/${item}`)).picture_id).toBeNull();
    await check();
    expect((await get(`/${item}`)).picture_id).toBe(shown());
    expect((await get('/')).map((t: { picture_id: string }) => t.picture_id)).toEqual([shown()]);
  });
});
