import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import dns from 'dns';
import net from 'net';
import sharp from 'sharp';
import request from 'supertest';

// Stores, mail and chat are fakes; everything between them is real.
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../pictures/fetch.js', async original => ({ ...await original<object>(), fetchPicture: vi.fn() }));
vi.mock('../scraper/extractor.js', async original => ({ ...await original<object>(), extractPrice: vi.fn() }));
vi.mock('../notifications/discord.js', async original => ({
  ...await original<object>(), sendDiscordPriceAlert: vi.fn(async () => true), sendDiscordErrorAlert: vi.fn(async () => true), sendDiscordBasketAlert: vi.fn(async () => true),
}));
vi.mock('../notifications/purchase-arm.js', () => ({ firePurchaseArm: vi.fn(async () => undefined) }));
vi.mock('../notifications/email.js', async original => ({ ...await original<object>(), sendEmail: vi.fn(async () => undefined) }));
vi.mock('../config.js', async original => ({ ...await original<object>(), isEmailConfigured: () => true }));
const beforeAlert = vi.hoisted(() => ({ run: null as null | (() => void) }));
vi.mock('../ai/generators.js', async original => {
  const real = await original<typeof import('../ai/generators.js')>();
  return { ...real, computeSignalsAndVerdictForTracker: async (...a: Parameters<typeof real.computeSignalsAndVerdictForTracker>) => {
    const out = await real.computeSignalsAndVerdictForTracker(...a);
    beforeAlert.run?.();
    return out;
  } };
});

import { createApp } from '../app.js';
import { addItem, lookUp, undoItem } from '../app-keys/adds.js';
import { createAppKey, type AppKeyRef } from '../app-keys/keys.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { foreignTarget, setFirstTarget } from '../db/app-adds.js';
import { addTrackerUrl, deleteTrackerUrl, getTrackerById, getTrackerUrlsForTracker, setSetting } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { logger } from '../logger.js';
import { sendDiscordBasketAlert, sendDiscordPriceAlert } from '../notifications/discord.js';
import { sendEmail } from '../notifications/email.js';
import { EMAIL_BATCH_WINDOW_MS, flushEmailOutbox } from '../notifications/email-outbox.js';
import { fetchPicture } from '../pictures/fetch.js';
import { _test as pictures } from '../pictures/queue.js';
import { _setPicturesDirForTests } from '../pictures/storage.js';
import { evaluateAndFireForProject } from '../projects/firer.js';
import { extractPrice, type ScrapeOutcome } from '../scraper/extractor.js';
import { ScrapeError } from '../scraper/retry.js';
import { checkTrackerUrl } from './cron.js';

// Made-up data only.
const ANN = 1;
const LAMP = 'https://shop.example/lamp';
const REF = 'send-0001';
let key: AppKeyRef;
let dir: string;
/** Runs once, while a shop's name is being looked up. */
let duringLookup: null | (() => void) = null;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(Buffer.alloc(32, 7).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('ann@household.example', 'h', 'Ann')").run();
  setSetting('discord_webhook_url', 'https://chat.example/hook', ANN);
  duringLookup = null;
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, _o: unknown, cb: (...a: unknown[]) => void) => {
    // The test's own server.
    if (host === 'localhost' || net.isIP(host)) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
    const run = duringLookup;
    duringLookup = null;
    run?.();
    cb(null, [{ address: '203.0.114.10', family: 4 }]);
  }) as typeof dns.lookup);
  const made = createAppKey(ANN, 'Helper');
  if (!made.ok) throw new Error('no key');
  key = { id: made.summary.id, userId: ANN };
  dir = mkdtempSync(join(tmpdir(), 'app-items-'));
  mkdirSync(join(dir, 'p'));
  _setPicturesDirForTests(join(dir, 'p'));
  pictures.reset();
  beforeAlert.run = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  _setDbForTesting(null);
  resetCrypto();
  rmSync(dir, { recursive: true, force: true });
});

type Priced = Partial<Extract<ScrapeOutcome, { price: number }>>;
const page = (more: Priced = {}, url = LAMP): ScrapeOutcome => ({ price: 100, currency: 'USD', strategy: 'json-ld', finalUrl: url, title: 'Lamp', ...more });
async function add(link = LAMP, target: number | null = null, currency: string | null = null) {
  const a = await addItem(key, REF, { link, target, currency });
  if ('refused' in a || a.item.state !== 'added') throw new Error(JSON.stringify(a));
  return a.item.item_id;
}
const stores = (id: number) => getTrackerUrlsForTracker(id);
const read = (storeId: number, outcome: ScrapeOutcome) => checkTrackerUrl(storeId, false, async () => outcome);
const target = (id: number) => getTrackerById(id)!.threshold_price;
const look = () => { const a = lookUp(key, REF); return 'refused' in a ? null : a.item; };
const undo = () => { const a = undoItem(key, REF); return 'refused' in a ? a.refused : a.item.state; };
const rows = (table: string) => getDb().prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
const cookie = () => `access_token=${sessionToken({ userId: ANN, email: 'ann@household.example', role: 'user' })}`;

describe('the first target', () => {
  it('is 10% below the first good read, rounded down, and that read sends nothing', async () => {
    const id = await add();
    await read(stores(id)[0].id, page({ price: 19.99 }));
    expect(target(id)).toBe(17.99);
    expect(look()).toMatchObject({ reading: 'read', price: 19.99, currency: 'USD', target: 17.99, target_state: 'set' });
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    // From then on it is a target like any other, and stays what it is.
    await read(stores(id)[0].id, page({ price: 17.5 }));
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(target(id)).toBe(17.99);
    expect(undo()).toBe('undone');
  });

  it('is whole yen, and none when nothing is left', async () => {
    const id = await add('https://www.amazon.co.jp/dp/B0TESTAAAA');
    await read(stores(id)[0].id, page({ price: 1999 }, 'https://www.amazon.co.jp/dp/B0TESTAAAA'));
    expect(target(id)).toBe(1799);
    undo();
    const cheap = await addItem(key, 'send-0002', { link: LAMP, target: null, currency: null });
    if ('refused' in cheap || cheap.item.state !== 'added') throw new Error('no item');
    await read(stores(cheap.item.item_id)[0].id, page({ price: 0.01 }));
    await read(stores(cheap.item.item_id)[0].id, page({ price: 50 }));
    expect(target(cheap.item.item_id)).toBeNull();
  });

  it('is stored with the read, or neither is', async () => {
    const id = await add();
    getDb().exec("CREATE TRIGGER no_target BEFORE UPDATE OF threshold_price ON trackers BEGIN SELECT RAISE(ABORT, 'made up'); END");
    await read(stores(id)[0].id, page());
    expect(rows('price_history')).toBe(0);
    getDb().exec('DROP TRIGGER no_target');
    await read(stores(id)[0].id, page());
    expect([rows('price_history'), target(id)]).toEqual([1, 90]);
  });

  it('waits for a read that is good', async () => {
    const id = await add();
    const [store] = stores(id);
    await read(store.id, page({ strategy: 'ai_fallback' }));
    await read(store.id, { outOfStock: true, finalUrl: LAMP, title: 'Lamp' });
    expect(look()).toMatchObject({ reading: 'sold_out', target_state: 'waiting' });
    await read(store.id, page({ readOnUrl: null }));
    expect([target(id), look()]).toEqual([null, expect.objectContaining({ target_state: 'waiting' })]);
    await read(store.id, page({ price: 80 }));
    expect(target(id)).toBe(72);
  });

  it.each([['doubted', { doubted: true }], ['read by the model', { byAi: true }], ['at a store that does not count', { counts: false }], ['on a page nobody knows', { placed: false }], ['nothing', { price: 0 }]])(
    'never from a price that is %s', async (_what, more) => {
      const id = await add();
      const good = { price: 100, currency: 'USD', byAi: false, doubted: false, counts: true, placed: true };
      expect(setFirstTarget(id, stores(id)[0].id, { ...good, ...more })).toBeNull();
      expect(target(id)).toBeNull();
      expect(setFirstTarget(id, stores(id)[0].id, good)).toBe(90);
    });

  it('waits while a price is held, and while its store does not count', async () => {
    const id = await add();
    const [store] = stores(id);
    const label = getDb().prepare('UPDATE tracker_urls SET condition = ?');
    label.run('refurb');
    await read(store.id, page());
    expect(target(id)).toBeNull();
    label.run('new');
    await read(store.id, page({ price: 200, strategy: 'regex' }));
    expect([getDb().prepare('SELECT source FROM price_history ORDER BY id DESC').pluck().get(), target(id)]).toEqual(['regex-held', null]);
    await read(store.id, page());
    expect(target(id)).toBe(90);
  });

  it('waits when a price is so far below the one before that it may be a misread', async () => {
    const id = await add();
    const [store] = stores(id);
    await read(store.id, page({ readOnUrl: null }));
    await read(store.id, page({ price: 20 }));
    expect(target(id)).toBeNull();
    await read(store.id, page());
    expect(target(id)).toBe(90);
  });

  it('leaves one that is there: an older build may have let the owner set it unnoticed', async () => {
    const id = await add();
    getDb().prepare('UPDATE trackers SET threshold_price = 7').run();
    await read(stores(id)[0].id, page());
    expect(target(id)).toBe(7);
  });

  it('is no longer awaited once the store it comes from is gone', async () => {
    const id = await add();
    addTrackerUrl(id, 'https://other.example/lamp');
    deleteTrackerUrl(stores(id)[0].id, id);
    expect(look()).toMatchObject({ target_state: 'none' });
  });

  it('comes from the store the app added, not from one its owner adds', async () => {
    const id = await add();
    const other = addTrackerUrl(id, 'https://other.example/lamp');
    await read(other.id, page({ price: 50 }, 'https://other.example/lamp'));
    expect(target(id)).toBeNull();
    await read(stores(id)[0].id, page());
    expect(target(id)).toBe(90);
  });

  it('comes from the new link when the owner changed the link first', async () => {
    const id = await add();
    vi.mocked(extractPrice).mockImplementation(async url => page({ price: 60 }, url));
    const link = { url: 'https://other.example/lamp', condition: 'new' };
    const path = `/api/trackers/${id}/urls/${stores(id)[0].id}/link`;
    const app = createApp();
    const res = await request(app).post(path).set('Cookie', cookie()).send({ ...link, seen: { name: 'Lamp', price: 60, currency: 'USD', url: link.url } });
    expect(res.body.changed).toBe(true);
    expect(target(id)).toBe(54);
    expect(undo()).toBe('touched');
    // The owner's own link may lead anywhere.
    vi.mocked(extractPrice).mockClear();
    await checkTrackerUrl(stores(id)[0].id);
    expect(vi.mocked(extractPrice).mock.calls[0][2]).not.toHaveProperty('sameShopOnly');
  });

  it('never comes once the owner set one, also when they clear it again; an unrelated edit changes nothing', async () => {
    const id = await add();
    const app = createApp();
    const edit = (body: object) => request(app).put(`/api/trackers/${id}`).set('Cookie', cookie()).send(body);
    await edit({ threshold_price: null, check_interval_minutes: 720 });
    expect(look()).toMatchObject({ target_state: 'waiting' });
    await edit({ threshold_price: 40 });
    await edit({ threshold_price: null });
    expect(look()).toMatchObject({ target_state: 'none' });
    await read(stores(id)[0].id, page());
    expect(target(id)).toBeNull();
  });
});

describe('a target that was sent', () => {
  it('alerts at the first read when the price is there already', async () => {
    const id = await add(LAMP, 100, 'USD');
    await read(stores(id)[0].id, page());
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
  });

  it('in another currency is taken off before that read decides anything, and no other comes', async () => {
    const id = await add('https://amzn.to/abc', 100, 'USD');
    const uk = 'https://www.amazon.co.uk/dp/B0TESTAAAA';
    await read(stores(id)[0].id, page({ price: 20 }, uk));
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(look()).toMatchObject({ price: 20, currency: 'GBP', target: null, target_state: 'other_currency' });
    await read(stores(id)[0].id, page({ price: 19 }, uk));
    expect(target(id)).toBeNull();
    expect(undo()).toBe('undone');
  });

  const UK = 'https://www.amazon.co.uk/dp/B0TESTAAAA';
  const alerts = () => vi.mocked(sendDiscordPriceAlert).mock.calls.length;

  it.each([[10, 80, 0], [null, 80, 0], [90, 80, 1]])('decides nothing when the owner changed it to %s during the first read', async (to, price, sent) => {
    const id = await add('https://amzn.to/abc', 100, 'USD');
    const app = createApp();
    await checkTrackerUrl(stores(id)[0].id, false, async () => {
      await request(app).put(`/api/trackers/${id}`).set('Cookie', cookie()).send({ threshold_price: to });
      return page({ price }, UK);
    });
    expect([alerts(), target(id)]).toEqual([sent, to]);
  });

  it('goes too when its owner changed the link to a shop with another currency', async () => {
    const id = await add('https://amzn.to/abc', 100, 'USD');
    vi.mocked(extractPrice).mockImplementation(async url => page({ price: 95 }, url));
    const res = await request(createApp()).post(`/api/trackers/${id}/urls/${stores(id)[0].id}/link`).set('Cookie', cookie())
      .send({ url: UK, condition: 'new', seen: { name: 'Lamp', price: 95, currency: 'GBP', url: UK } });
    expect(res.body.changed).toBe(true);
    await read(stores(id)[0].id, page({ price: 90 }, UK));
    expect([alerts(), target(id), look()]).toEqual([0, null, expect.objectContaining({ target_state: 'other_currency' })]);
  });

  it('says nothing about a price at a store its owner added, and stays for its own', async () => {
    const id = await add('https://amzn.to/abc', 100, 'USD');
    const other = addTrackerUrl(id, UK);
    await read(other.id, page({ price: 80 }, UK));
    expect([alerts(), target(id)]).toEqual([0, 100]);
    await read(stores(id)[0].id, page({ price: 99 }, 'https://www.amazon.com/dp/B0TESTAAAA'));
    expect([alerts(), target(id)]).toEqual([1, 100]);
    // Its own store gone, the other one is all there is.
    deleteTrackerUrl(stores(id)[0].id, id);
    await read(other.id, page({ price: 79 }, UK));
    expect([alerts(), target(id)]).toEqual([1, null]);
  });

  it.each([['GBP', 0], ['USD', 1]])('is no limit for a purchase in another currency (%s)', async (currency, purchases) => {
    const id = await add('https://amzn.eu/d/abc', 100, currency);
    getDb().prepare('UPDATE trackers SET buy_armed = 1').run();
    const us = 'https://www.amazon.com/dp/B0TESTAAAA';
    const other = addTrackerUrl(id, us);
    await read(other.id, { outOfStock: true, finalUrl: us, title: 'Lamp' });
    // Back in stock: news whatever the target is.
    await read(other.id, page({ price: 80 }, us));
    expect([rows('purchase_intents'), alerts(), target(id)]).toEqual([purchases, 1 - purchases, 100]);
  });

  it.each([['GBP', null], ['USD', 80]])('keeps no price marked as seen in another currency (%s)', async (currency, mark) => {
    const us = 'https://www.amazon.com/dp/B0TESTAAAA';
    const id = await add('https://amzn.eu/d/abc', 100, currency);
    const other = addTrackerUrl(id, us);
    getDb().prepare("UPDATE tracker_urls SET quiet_price = 80, availability = 'in_stock' WHERE id = ?").run(other.id);
    await read(other.id, page({ price: 85 }, us));
    expect(getDb().prepare('SELECT quiet_price FROM tracker_urls WHERE id = ?').pluck().get(other.id)).toBe(mark);
  });

  it('stays while a store is left that has its currency, also once its own is gone', async () => {
    const us = 'https://www.amazon.com/dp/B0TESTAAAA';
    const id = await add('https://amzn.to/abc', 100, 'USD');
    const [dollars, pounds] = [addTrackerUrl(id, us), addTrackerUrl(id, UK)];
    deleteTrackerUrl(stores(id)[0].id, id);
    await read(pounds.id, page({ price: 80 }, UK));
    expect([alerts(), target(id)]).toEqual([0, 100]);
    await read(dollars.id, page({ price: 90 }, us));
    expect([alerts(), target(id)]).toEqual([1, 100]);
  });

  it('counts for nothing at a short link that does not say where it led, also in the currency it seems to have', async () => {
    const id = await add('https://amzn.to/abc', 100, 'USD');
    await read(stores(id)[0].id, page({ price: 30, readOnUrl: null }, 'https://amzn.to/abc'));
    expect([alerts(), target(id)]).toEqual([0, 100]);
    expect(foreignTarget(id, stores(id)[0].id, { currency: 'GBP', placed: false, short: false })).toBe('not_here');
    expect(target(id)).toBe(100);
  });

  it('neither goes nor counts when a short link does not say where it led', async () => {
    const id = await add('https://amzn.eu/d/abc', 100, 'GBP');
    const [store] = stores(id);
    const unknown = { short: true, placed: false };
    expect(foreignTarget(id, store.id, { currency: 'USD', ...unknown })).toBe('not_here');
    expect(foreignTarget(id, store.id, { currency: 'GBP', ...unknown })).toBe('not_here');
    await read(store.id, page({ price: 30, strategy: 'css-selector', readOnUrl: null }, 'https://amzn.eu/d/abc'));
    expect([alerts(), target(id)]).toEqual([0, 100]);
    await read(store.id, page({ price: 30 }, UK));
    expect(target(id)).toBe(100);
  });

  it('that was taken off is history once the owner set and cleared one of their own', async () => {
    const id = await add('https://amzn.to/abc', 100, 'USD');
    await read(stores(id)[0].id, page({ price: 20 }, UK));
    const app = createApp();
    for (const threshold_price of [15, null]) await request(app).put(`/api/trackers/${id}`).set('Cookie', cookie()).send({ threshold_price });
    expect(look()).toMatchObject({ target: null, target_state: 'none' });
  });

  it('stays when the owner gave the item that very amount since', async () => {
    const id = await add('https://amzn.to/abc', 100, 'USD');
    const app = createApp();
    for (const threshold_price of [90, 100]) await request(app).put(`/api/trackers/${id}`).set('Cookie', cookie()).send({ threshold_price });
    await read(stores(id)[0].id, page({ price: 120 }, 'https://www.amazon.co.uk/dp/B0TESTAAAA'));
    expect(target(id)).toBe(100);
  });
});

it('says sold out also when there was a price before', async () => {
  const id = await add();
  await read(stores(id)[0].id, page({ price: 50 }));
  await read(stores(id)[0].id, { outOfStock: true, finalUrl: LAMP, title: 'Lamp' });
  expect(look()).toMatchObject({ reading: 'sold_out' });
  await read(stores(id)[0].id, page({ price: 50 }));
  expect(look()).toMatchObject({ reading: 'read', price: 50 });
  // One store out, another not.
  const other = addTrackerUrl(id, 'https://other.example/lamp');
  await read(other.id, page({ price: 60 }, 'https://other.example/lamp'));
  await read(stores(id)[0].id, { outOfStock: true, finalUrl: LAMP, title: 'Lamp' });
  expect(look()).toMatchObject({ reading: 'read' });
});

it('takes the page\'s title without mentions and markup, and an Undo still works', async () => {
  const id = await add();
  await read(stores(id)[0].id, page({ title: '@everyone **Lamp** [buy](https://x.example) <@12> LX_20' }));
  expect(getTrackerById(id)!.name).toBe('everyone Lamp buy LX_20');
  expect(undo()).toBe('undone');
});

it('says that a link left its shop, in words an older build can show too, and tells the owner after the usual failures', async () => {
  const id = await add();
  const [store] = stores(id);
  const fail = () => checkTrackerUrl(store.id, false, async () => { throw new ScrapeError('x', false, undefined, false, 'left_shop'); });
  await fail();
  expect(stores(id)[0]).toMatchObject({ failure_kind: 'no_price', last_error: 'That link left the shop.', status: 'active' });
  expect(look()).toMatchObject({ reading: 'cant_read', reason: 'left_shop', price: null });
  const own = await request(createApp()).get(`/api/trackers/${id}`).set('Cookie', cookie());
  // A page open since before the update knows only the kinds it had.
  expect(own.body.problem).toMatchObject({ kind: 'no_price', left_shop: true });
  await read(store.id, page());
  expect(look()).toMatchObject({ reading: 'read' });
});

it('asks every check of the link that was sent to stay at its shop, and of no other', async () => {
  vi.mocked(extractPrice).mockImplementation(async url => page({}, url));
  const id = await add();
  const other = addTrackerUrl(id, 'https://other.example/lamp');
  for (let i = 0; i < 2; i++) for (const s of [stores(id)[0], other]) await checkTrackerUrl(s.id);
  expect(vi.mocked(extractPrice).mock.calls.map(c => [c[0], c[2]?.sameShopOnly])).toEqual([
    [LAMP, true], [other.url, undefined], [LAMP, true], [other.url, undefined],
  ]);
});

describe('what finishes after an Undo', () => {
  const nothingLeft = () => {
    for (const t of ['trackers', 'tracker_urls', 'price_history', 'notifications', 'tracker_pictures', 'email_outbox', 'public_product_slugs']) expect(rows(t), t).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
  };

  it.each<[string, () => ScrapeOutcome]>([
    ['a price at the target', () => page()],
    ['sold out', () => ({ outOfStock: true, finalUrl: LAMP, title: 'Lamp' })],
    ['a page that fails', () => { throw new ScrapeError('no', false, 404); }],
    ['a store that is blocked', () => { throw new ScrapeError('no', false, 403, true); }],
    ['a fault of our own', () => { throw new TypeError('made up'); }],
  ])('a check under way: %s', async (_what, outcome) => {
    const id = await add(LAMP, 100, 'USD');
    const done = await checkTrackerUrl(stores(id)[0].id, false, async () => {
      expect(undo()).toBe('undone');
      return outcome();
    });
    expect(done).toBeUndefined();
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    nothingLeft();
  });

  it('an alert that waits for its text', async () => {
    const id = await add(LAMP, 100, 'USD');
    beforeAlert.run = () => { expect(undo()).toBe('undone'); };
    await read(stores(id)[0].id, page());
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    nothingLeft();
  });

  it('an alert already with its sender: it goes out, and nothing is written', async () => {
    const id = await add(LAMP, 100, 'USD');
    vi.mocked(sendDiscordPriceAlert).mockImplementationOnce(async () => { expect(undo()).toBe('undone'); return true; });
    await read(stores(id)[0].id, page());
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    nothingLeft();
  });

  it('an email that is queued, or just being sent', async () => {
    setSetting('email_recipient', 'ann@household.example', ANN);
    let id = await add(LAMP, 100, 'USD');
    await read(stores(id)[0].id, page());
    expect(rows('email_outbox')).toBe(1);
    expect(undo()).toBe('undone');
    await flushEmailOutbox(Date.now() + EMAIL_BATCH_WINDOW_MS + 1000);
    expect(sendEmail).not.toHaveBeenCalled();
    nothingLeft();

    for (const [i, sent] of [async () => undefined, async () => { throw new Error('mail server said no'); }].entries()) {
      const ref = `send-mail-${i}`;
      const a = await addItem(key, ref, { link: LAMP, target: 100, currency: 'USD' });
      if ('refused' in a || a.item.state !== 'added') throw new Error('no item');
      id = a.item.item_id;
      await read(stores(id)[0].id, page());
      vi.mocked(sendEmail).mockImplementationOnce(async () => { undoItem(key, ref); return sent(); });
      await flushEmailOutbox(Date.now() + EMAIL_BATCH_WINDOW_MS + 1000);
      nothingLeft();
    }
  });

  it('a picture: one being fetched is not kept, and one it has goes at once', async () => {
    const png = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#336699' } }).png().toBuffer();
    const picture = { url: 'https://shop.example/lamp.png', fromProduct: true };
    vi.mocked(fetchPicture).mockImplementationOnce(async () => png);
    let id = await add();
    await read(stores(id)[0].id, page({ picture }));
    await pictures.idle();
    expect(readdirSync(join(dir, 'p'))).toHaveLength(1);
    expect(undo()).toBe('undone');
    expect(readdirSync(join(dir, 'p'))).toEqual([]);

    for (const [i, answer] of [async () => png, async () => { throw new Error('gone'); }].entries()) {
      const ref = `send-pic-${i}`;
      const a = await addItem(key, ref, { link: LAMP, target: null, currency: null });
      if ('refused' in a || a.item.state !== 'added') throw new Error('no item');
      id = a.item.item_id;
      vi.mocked(fetchPicture).mockImplementationOnce(async () => { expect(undoItem(key, ref)).toMatchObject({ item: { state: 'undone' } }); return answer(); });
      await read(stores(id)[0].id, page({ picture }));
      await pictures.idle();
      expect(readdirSync(join(dir, 'p'))).toEqual([]);
      nothingLeft();
    }
  });

  it('a project\'s check that began while the item was in it', async () => {
    const id = await add(LAMP, 100, 'USD');
    const db = getDb();
    getDb().prepare('UPDATE trackers SET last_price = 50').run();
    getDb().prepare('UPDATE tracker_urls SET last_price = 50').run();
    const project = Number(db.prepare("INSERT INTO projects (user_id, name, target_total) VALUES (?, 'Hall', 60)").run(ANN).lastInsertRowid);
    db.prepare('INSERT INTO project_trackers (project_id, tracker_id) VALUES (?, ?)').run(project, id);
    expect(undo()).toBe('touched');
    vi.mocked(sendDiscordBasketAlert).mockImplementationOnce(async () => {
      db.prepare('DELETE FROM project_trackers').run();
      expect(undo()).toBe('undone');
      return true;
    });
    await evaluateAndFireForProject(project);
    expect(sendDiscordBasketAlert).toHaveBeenCalledTimes(1);
    nothingLeft();
  });

  it('its owner adding a store or changing its link: 404', async () => {
    const app = createApp();
    const link = { url: 'https://other.example/lamp', condition: 'new' };
    const during = async (call: (id: number, store: number) => request.Test, when: 'address' | 'page' | 'failing page', ref: string) => {
      const a = await addItem(key, ref, { link: LAMP, target: null, currency: null });
      if ('refused' in a || a.item.state !== 'added') throw new Error('no item');
      const gone = () => { expect(undoItem(key, ref)).toMatchObject({ item: { state: 'undone' } }); };
      if (when === 'address') {
        duringLookup = gone;
      } else {
        vi.mocked(extractPrice).mockImplementationOnce(async url => { gone(); if (when === 'page') return page({}, url); throw new ScrapeError('no', false, 404); });
      }
      const res = await call(a.item.item_id, stores(a.item.item_id)[0].id);
      expect(res.status, `${ref} ${when}`).toBe(404);
      nothingLeft();
    };
    const post = (path: string, body: object) => request(app).post(path).set('Cookie', cookie()).send(body);
    await during(id => post(`/api/trackers/${id}/urls`, link), 'address', 'send-store');
    for (const when of ['address', 'page', 'failing page'] as const) {
      await during((id, s) => post(`/api/trackers/${id}/urls/${s}/link/check`, link), when, `send-check-${when.length}`);
      await during((id, s) => post(`/api/trackers/${id}/urls/${s}/link`, { ...link, seen: null }), when, `send-change-${when.length}`);
    }
  });
});
