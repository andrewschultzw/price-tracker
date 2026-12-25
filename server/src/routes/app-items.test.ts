import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import dns from 'dns';
import http from 'http';
import net, { type AddressInfo } from 'net';
import type express from 'express';
import request from 'supertest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const previews = vi.hoisted(() => ({ taken: 0 }));
vi.mock('../scraper/preview-cache.js', async original => {
  const real = await original<typeof import('../scraper/preview-cache.js')>();
  return { ...real, takePreview: (...a: Parameters<typeof real.takePreview>) => { previews.taken++; return real.takePreview(...a); } };
});

import { createApp } from '../app.js';
import { config } from '../config.js';
import { addItem, ADDS_PER_DAY, CHECK_LIMIT_MS, CHECKS_PER_KEY, KEEP_DAYS, sweepAppAdds, UNDOS_PER_DAY } from '../app-keys/adds.js';
import { APP_KEY_DAYS, createAppKey, revokeAppKey } from '../app-keys/keys.js';
import { _resetTriesForTests, REFUSED_PER_WINDOW } from '../auth/refused-keys.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { createTracker, createUserApiToken, getTrackerById, getTrackerUrlsForTracker } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { rememberPreview } from '../scraper/preview-cache.js';
import { logger } from '../logger.js';
import { CALLS_PER_WINDOW } from './app-items.js';

// Made-up users, shops and refs. Keys are made in each test, never written here.
const [ANN, BEN] = [1, 2];
const REF = 'send-0001';
const LAMP = 'https://shop.example/lamp';
const HOUR = 3_600_000;
let app: express.Express;
let key: { id: number; key: string };
let lookups: string[];
let beforeAnswer: (() => Promise<void> | void) | null;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(Buffer.alloc(32, 7).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  // Admins: they may use addresses inside, but not through a key.
  for (const name of ['Ann', 'Ben']) db.prepare("INSERT INTO users (email, password_hash, display_name, role) VALUES (?, 'h', ?, 'admin')").run(`${name}@household.example`, name);
  _resetTriesForTests();
  previews.taken = 0;
  lookups = [];
  beforeAnswer = null;
  vi.clearAllMocks();
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, _o: unknown, cb: (...a: unknown[]) => void) => {
    lookups.push(host);
    const address = net.isIP(host) ? host : host === 'inside.example' ? '10.0.0.8' : host === 'localhost' ? '127.0.0.1' : '203.0.114.10';
    if (host === 'missing.example') return cb(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }));
    if (host === 'slow.example') return cb(Object.assign(new Error('try again'), { code: 'EAI_AGAIN' }));
    // Not for the test's own connections to the app.
    void Promise.resolve(host.endsWith('.example') ? beforeAnswer?.() : undefined).then(() => cb(null, [{ address, family: 4 }]));
  }) as typeof dns.lookup);
  app = createApp();
  key = newKey(ANN);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  _setDbForTesting(null);
  resetCrypto();
});

function newKey(user: number, now?: number) {
  const made = createAppKey(user, 'Weekend helper', now);
  if (!made.ok) throw new Error('no key');
  return { id: made.summary.id, key: made.key };
}
const at = (ref: string) => `/api/app/items/${ref}`;
const put = (body: object = { link: LAMP }, ref = REF, k = key.key) => request(app).put(at(ref)).set('X-App-Key', k).send(body);
const get = (ref = REF, k = key.key) => request(app).get(at(ref)).set('X-App-Key', k);
const undo = (ref = REF, k = key.key) => request(app).delete(at(ref)).set('X-App-Key', k);
const items = () => getDb().prepare('SELECT * FROM trackers ORDER BY id').all() as Array<{ id: number; user_id: number; name: string; url: string; threshold_price: number | null; app_key_id: number | null }>;
const lines = () => getDb().prepare('SELECT COUNT(*) FROM app_key_adds').pluck().get();
const lastAdd = (user = ANN) => getDb().prepare('SELECT last_add_at FROM users WHERE id = ?').pluck().get(user);
const cookie = (id: number) => `access_token=${sessionToken({ userId: id, email: 'x@household.example', role: 'admin' })}`;
const logged = () => JSON.stringify([logger.info, logger.warn, logger.error, logger.debug].map(f => vi.mocked(f).mock.calls));

describe('adding an item', () => {
  it('makes a private item of the key\'s user, due at once, without loading a page or a preview', async () => {
    rememberPreview(ANN, LAMP, null, { price: 5, currency: 'USD', strategy: 'json-ld', finalUrl: LAMP, title: 'Lamp' }, undefined, 'new');
    const res = await put();
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const [item] = items();
    expect(item).toMatchObject({ user_id: ANN, url: LAMP, name: 'New item from shop.example', threshold_price: null, app_key_id: key.id });
    expect(res.body).toEqual({
      state: 'added', reading: 'waiting', price: null, currency: null, target: null, target_state: 'waiting',
      item_url: `${config.publicUrl}/tracker/${item.id}`, key_works_until: expect.any(String),
    });
    expect(Date.parse(res.body.key_works_until)).toBeGreaterThan(Date.now() + (APP_KEY_DAYS - 1) * 24 * HOUR);
    expect(getTrackerUrlsForTracker(item.id)[0].last_checked_at).toBeNull();
    expect(previews.taken).toBe(0);
    expect(getDb().prepare('SELECT COUNT(*) FROM public_product_slugs').pluck().get()).toBe(0);
  });

  it('takes a target with its currency, both or neither', async () => {
    const res = await put({ link: LAMP, target: 24.5, currency: 'USD' });
    expect(res.body).toMatchObject({ target: 24.5, target_state: 'set' });
    expect(items()[0].threshold_price).toBe(24.5);
    for (const [i, bad] of [
      { target: 5 }, { currency: 'USD' }, { target: 0, currency: 'USD' }, { target: -1, currency: 'USD' }, { target: '5', currency: 'USD' },
      { target: 5, currency: 'usd' }, { target: 5, currency: 'XXX' }, { target: null, currency: null }, { name: 'Lamp' }, { app_key_id: 1 },
    ].entries()) {
      const r = await put({ link: `https://shop.example/${i}`, ...bad }, `send-bad-${i}`);
      expect([r.status, r.body.code], JSON.stringify(bad)).toEqual([400, 'bad_request']);
    }
    // More than a number can hold.
    const huge = await request(app).put(at('send-huge')).set('X-App-Key', key.key).set('Content-Type', 'application/json').send(`{"link":"${LAMP}2","target":1e999,"currency":"USD"}`);
    expect(huge.status).toBe(400);
    expect(items()).toHaveLength(1);
  });

  it('refuses a target in another currency than the store\'s, but lets a short link\'s first read decide', async () => {
    expect((await put({ link: 'https://www.amazon.co.uk/dp/B0TESTAAAA', target: 20, currency: 'USD' })).body.code).toBe('other_currency');
    expect((await put({ link: 'https://www.amazon.co.uk/dp/B0TESTAAAA', target: 20, currency: 'GBP' })).status).toBe(201);
    expect((await put({ link: 'https://amzn.to/abc', target: 20, currency: 'USD' }, 'send-0002')).status).toBe(201);
  });

  it('refuses links it must not add, and keeps nothing of them', async () => {
    for (const link of [
      'http://shop.example/lamp', 'ftp://shop.example/lamp', 'shop.example/lamp', '', 'https://', 'https://ann:pw@shop.example/lamp', 'https://ann@shop.example/lamp',
      'https://shop.example:8443/lamp', 'https://shop.example./lamp', 'https://shop.example/a b', 'https://shop.example/\nlamp', `https://shop.example/${'x'.repeat(2000)}`,
      'https://inside.example/lamp', 'https://10.0.0.8/lamp', 'https://127.0.0.1/lamp', 'https://localhost/lamp', 'https://[::1]/lamp',
      // A name that doesn't exist answers as one inside does.
      'https://missing.example/lamp',
      'https://*lamp*.example/', 'https://_lamp_.example/', 'https://lamp/', `https://${'a.'.repeat(130)}example/`,
    ]) {
      const r = await put({ link });
      expect([r.status, r.body.code], link.slice(0, 60)).toEqual([422, 'link_not_allowed']);
    }
    const blocked = await put({ link: 'https://www.homedepot.com/p/1' });
    expect([blocked.status, blocked.body.code]).toEqual([422, 'shop_not_readable']);
    expect(items()).toEqual([]);
    expect(lines()).toBe(0);
    expect(lastAdd()).toBeNull();
    // The same ref can be sent again with a link that works.
    expect((await put()).status).toBe(201);
  });

  it('says so when the user has the item, and tells nothing about it', async () => {
    const own = createTracker({ name: 'My lamp', url: LAMP, user_id: ANN, threshold_price: 9 });
    createTracker({ name: 'Their mug', url: 'https://shop.example/mug', user_id: BEN });
    const res = await put();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'already_there', key_works_until: expect.any(String) });
    expect((await get()).body).toEqual(res.body);
    expect(lastAdd()).toBeNull();
    // An Undo of it leaves the owner's own item, as often as it comes.
    expect((await undo()).body).toEqual(res.body);
    expect((await undo()).body).toEqual(res.body);
    expect(getTrackerById(own.id)).toMatchObject({ name: 'My lamp', threshold_price: 9 });
    // Someone else's item doesn't count.
    expect((await put({ link: 'https://shop.example/mug' }, 'send-0002')).status).toBe(201);
  });
});

describe('the same add again', () => {
  it('gives the same item, however often and also at once', async () => {
    const answers = await Promise.all([put(), put(), put()]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 200, 201]);
    expect((await put()).body).toEqual(answers[0].body);
    expect(items()).toHaveLength(1);
    expect(lines()).toBe(1);
  });

  it('gives how the item is now', async () => {
    await put();
    getDb().prepare('UPDATE trackers SET last_price = 12, threshold_price = 10').run();
    expect((await put()).body).toMatchObject({ state: 'added', reading: 'read', price: 12, currency: 'USD', target: 10 });
  });

  it('refuses another link or target under the same ref', async () => {
    await put({ link: LAMP, target: 5, currency: 'USD' });
    for (const other of [{ link: LAMP }, { link: LAMP, target: 6, currency: 'USD' }, { link: `${LAMP}2`, target: 5, currency: 'USD' }]) {
      const r = await put(other);
      expect([r.status, r.body.code]).toEqual([409, 'different_content']);
    }
    expect(items()).toHaveLength(1);
  });

  it('doesn\'t bring back an item its owner deleted', async () => {
    await put();
    await request(app).delete(`/api/trackers/${items()[0].id}`).set('Cookie', cookie(ANN));
    for (const r of [await put(), await get(), await undo()]) expect([r.status, r.body.state]).toEqual([200, 'removed']);
    expect(items()).toEqual([]);
  });

  it('adds nothing once undone, whatever is sent', async () => {
    await put();
    expect((await undo()).body).toEqual({ state: 'undone', key_works_until: expect.any(String) });
    for (const r of [await put(), await put({ link: `${LAMP}2` }), await put({ link: 7 }), await undo(), await get()]) {
      expect([r.status, r.body.state]).toEqual([200, 'undone']);
    }
    expect(items()).toEqual([]);
  });

  it('adds nothing when the undo came first', async () => {
    const first = await undo();
    expect([first.status, first.body.state]).toEqual([200, 'never_added']);
    expect((await undo()).body.state).toBe('never_added');
    const late = await put({ link: LAMP, target: 5, currency: 'USD' });
    expect([late.status, late.body.state]).toEqual([200, 'undone']);
    expect(items()).toEqual([]);
  });

  it('adds nothing when the undo comes while the address is looked up', async () => {
    let undone;
    beforeAnswer = async () => { beforeAnswer = null; undone = (await undo()).body.state; };
    const res = await put();
    expect(undone).toBe('never_added');
    expect([res.status, res.body.state]).toEqual([200, 'undone']);
    expect(items()).toEqual([]);
  });

  it('adds nothing when the key is revoked, or the account paused, while the address is looked up', async () => {
    beforeAnswer = () => { revokeAppKey(key.id, ANN); };
    expect((await put()).status).toBe(401);
    beforeAnswer = null;
    key = newKey(ANN);
    beforeAnswer = () => { getDb().prepare("UPDATE users SET paused_at = datetime('now') WHERE id = ?").run(ANN); };
    expect((await put()).status).toBe(401);
    expect(items()).toEqual([]);
    expect(getDb().prepare('SELECT paused_at FROM users WHERE id = ?').pluck().get(ANN)).not.toBeNull();
  });

  it.each<['put' | 'get' | 'delete', number]>([['put', 0], ['get', 1], ['delete', 1]])('a %s whose body is still on its way when the key is removed does nothing', async (method, before) => {
    if (before) await put();
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      const body = JSON.stringify({ link: LAMP });
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: method.toUpperCase(), path: at(REF),
          headers: { 'X-App-Key': key.key, 'Content-Type': 'application/json', 'Content-Length': body.length },
        }, res => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        req.write(body.slice(0, 5));
        // Its key has been let in once its use is noted.
        getDb().prepare('UPDATE app_keys SET last_used_at = NULL').run();
        const letIn = () => getDb().prepare('SELECT last_used_at FROM app_keys WHERE id = ?').pluck().get(key.id) !== null;
        const wait = setInterval(() => {
          if (!letIn()) return;
          clearInterval(wait);
          revokeAppKey(key.id, ANN);
          req.end(body.slice(5));
        }, 5);
      });
      expect(status).toBe(401);
      expect([items().length, lines()]).toEqual([before, before]);
    } finally {
      server.close();
    }
  });

  it('checks one address at a time for a key, and does not wait for another key\'s', async () => {
    let [now, most] = [0, 0];
    beforeAnswer = async () => { most = Math.max(most, ++now); await new Promise(r => setTimeout(r, 5)); now--; };
    const answers = await Promise.all([1, 2, 3, 4, 5].map(i => put({ link: `https://${i % 2 ? 'inside' : 'shop'}.example/${i}` }, `send-000${i}`)));
    expect(answers.map(a => a.status)).toEqual([422, 201, 422, 201, 422]);
    expect(most).toBe(1);
    let free = () => {};
    beforeAnswer = () => { beforeAnswer = null; return new Promise<void>(r => { free = r; }); };
    const held = put({ link: `${LAMP}9` }, 'send-0009').then(r => r.status);
    await vi.waitFor(() => expect(beforeAnswer).toBeNull());
    expect((await put({ link: LAMP }, REF, newKey(BEN).key)).status).toBe(201);
    free();
    expect(await held).toBe(201);
  });

  /** Holds the first address check until the returned function is called. */
  const hold = () => {
    let free = () => {};
    beforeAnswer = () => { beforeAnswer = null; return new Promise<void>(r => { free = r; }); };
    return () => free();
  };
  const shops = () => lookups.filter(h => h.endsWith('.example')).length;
  const addMany = (n: number) => Array.from({ length: n }, (_, i) => put({ link: `${LAMP}${i}` }, `send-many-${i}`).then(r => r));

  it('lets only so many adds of a key wait, and takes more once they are done', async () => {
    const free = hold();
    // Both that are too many, before any other gets its turn: they may come late.
    const refused: request.Response[] = [];
    const all = addMany(CHECKS_PER_KEY + 2).map(add => add.then(r => { if (r.status !== 201) refused.push(r); return r; }));
    await vi.waitFor(() => expect(refused).toHaveLength(2), { timeout: 4_000 });
    for (const r of refused) expect([r.status, r.body.code, r.headers['retry-after']]).toEqual([429, 'too_many_calls', '10']);
    free();
    const answers = await Promise.all(all);
    expect(answers.filter(a => a.status === 201)).toHaveLength(CHECKS_PER_KEY);
    expect((await put()).status).toBe(201);
  });

  describe('an address check that hangs', () => {
    let free: Array<() => void>;
    beforeEach(() => {
      free = [];
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      beforeAnswer = () => new Promise<void>(r => { free.push(r); });
    });
    afterEach(async () => {
      beforeAnswer = null;
      free.forEach(f => f());
      await new Promise(setImmediate);
    });
    it('is waited for only so long: the add goes through, and the key\'s next ones too', async () => {
      let done = false;
      const waits = put({ link: LAMP }).then(r => { done = true; return r; });
      await vi.waitFor(() => expect(free).toHaveLength(1), { interval: 5 });
      // waitFor moves this clock a little too, so not to the last millisecond.
      await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS - 500);
      await new Promise(r => setImmediate(() => setImmediate(r)));
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      expect((await waits).status).toBe(201);
      expect(logged()).toContain('took too long');
      beforeAnswer = null;
      expect((await put({ link: `${LAMP}2` }, 'send-0002')).status).toBe(201);
    });

    it.each(['shop', 'inside', 'missing'])('until it ends, no other name is looked up, for any key; %s', async name => {
      const adds = [LAMP, `https://${name}.example/mug`].map((link, i) => put({ link }, `send-hang-${i}`).then(r => r));
      await vi.waitFor(() => expect(free).toHaveLength(1), { interval: 5 });
      await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
      // The second one's turn came after that: it isn't looked up either.
      expect((await Promise.all(adds)).map(a => a.status)).toEqual([201, 201]);
      expect((await put({ link: `https://${name}.example/lamp` }, REF, newKey(BEN).key)).status).toBe(201);
      expect(shops()).toBe(1);
      // An address written as numbers needs no lookup.
      for (const inside of ['10.0.0.8', '127.0.0.1']) {
        expect((await put({ link: `https://${inside}/lamp` }, `send-${inside.replaceAll('.', '-')}`)).body.code).toBe('link_not_allowed');
      }
      beforeAnswer = null;
      free[0]();
      await new Promise(setImmediate);
      expect((await put({ link: 'https://inside.example/lamp' }, 'send-0009')).body.code).toBe('link_not_allowed');
      expect(shops()).toBe(2);
    });

    it.each([['an address inside', 'inside', null], ['no such name', 'shop', Object.assign(new Error('no such name'), { code: 'ENOTFOUND' })]])('may end with %s: it is over then too', async (_what, name, err) => {
      let end!: () => void;
      vi.mocked(dns.lookup).mockImplementationOnce(((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => {
        end = () => (err ? cb(err) : cb(null, [{ address: '10.0.0.8', family: 4 }]));
      }) as unknown as typeof dns.lookup);
      const add = addItem({ id: key.id, userId: ANN } as Parameters<typeof addItem>[0], REF, { link: `https://${name}.example/lamp`, target: null, currency: null });
      await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
      expect(await add).toMatchObject({ item: { state: 'added' } });
      end();
      await new Promise(setImmediate);
      beforeAnswer = null;
      expect((await put({ link: 'https://inside.example/lamp' }, 'send-0009')).body.code).toBe('link_not_allowed');
    });

    it('that ends in time isn\'t counted', async () => {
      for (let i = 0; i < 3; i++) {
        const add = put({ link: `${LAMP}${i}` }, `send-000${i}`).then(r => r);
        await vi.waitFor(() => expect(free).toHaveLength(i + 1), { interval: 5 });
        await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS - 500);
        free[i]();
        expect((await add).status).toBe(201);
        await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
      }
      expect(logged()).not.toContain('took too long');
    });
  });

  it('looks up nothing more for adds that waited while the key was removed', async () => {
    const free = hold();
    const all = addMany(4);
    await vi.waitFor(() => expect(beforeAnswer).toBeNull());
    await new Promise(r => setTimeout(r, 100));
    revokeAppKey(key.id, ANN);
    free();
    expect((await Promise.all(all)).map(a => a.status)).toEqual([401, 401, 401, 401]);
    expect([shops(), items().length]).toEqual([1, 0]);
  });

  it('adds nothing with a key that ended during the address check', async () => {
    const start = Date.now();
    const ending = newKey(ANN, start - APP_KEY_DAYS * 24 * HOUR + 60_000);
    const free = hold();
    const held = put({ link: LAMP }, REF, ending.key).then(r => r);
    await vi.waitFor(() => expect(beforeAnswer).toBeNull());
    vi.spyOn(Date, 'now').mockReturnValue(start + 120_000);
    free();
    expect((await held).status).toBe(401);
    expect(items()).toEqual([]);
  });

  it('refuses a shop name too long for an alert', async () => {
    const host = (n: number) => `${'a'.repeat(50)}.${'b'.repeat(n - 59)}.example`;
    expect((await put({ link: `https://${host(100)}/a` }, 'send-0100')).status).toBe(201);
    expect((await put({ link: `https://${host(101)}/a` }, 'send-0101')).body.code).toBe('link_not_allowed');
  });

  it('gives an address inside and one that does not exist the same reason', async () => {
    await put();
    const told = [];
    for (const kind of ['not_allowed', 'network']) {
      getDb().prepare("UPDATE tracker_urls SET consecutive_failures = 1, failure_kind = ?, last_error = 'x'").run(kind);
      told.push((await get()).body);
    }
    expect(told[0]).toMatchObject({ reading: 'cant_read', reason: 'network' });
    expect(told[0]).toEqual(told[1]);
  });

  it('keeps to its limit for a day when the last add comes twice at once', async () => {
    for (let i = 1; i < ADDS_PER_DAY; i++) await put({ link: `${LAMP}${i}` }, `send-day-${i}`);
    // The second waits for its turn while the first one's address is looked up.
    const free = hold();
    const both = ['a', 'b'].map(x => put({ link: `${LAMP}${x}` }, `send-last-${x}`).then(r => r));
    await vi.waitFor(() => expect(beforeAnswer).toBeNull());
    await new Promise(r => setTimeout(r, 100));
    free();
    const last = await Promise.all(both);
    expect(last.map(r => r.status).sort()).toEqual([201, 429]);
    expect(items()).toHaveLength(ADDS_PER_DAY);
  });

  it('adds a link whose name can\'t be looked up just now: its first read will tell', async () => {
    expect((await put({ link: 'https://slow.example/lamp' })).status).toBe(201);
  });
});

describe('undoing', () => {
  it('deletes an untouched item, and leaves no link or name', async () => {
    await put({ link: LAMP, target: 5, currency: 'USD' });
    expect((await undo()).body.state).toBe('undone');
    expect(items()).toEqual([]);
    expect(getDb().prepare('SELECT target_set, target_currency, name_hash, tracker_id, store_id FROM app_key_adds').get())
      .toEqual({ target_set: null, target_currency: null, name_hash: null, tracker_id: null, store_id: null });
  });

  it('leaves an item its owner shared a link to; looking the link up changes nothing', async () => {
    await put();
    const id = items()[0].id;
    await request(app).get('/api/trackers/match').query({ url: LAMP }).set('Cookie', cookie(ANN)).expect(200, { tracker_id: id });
    const ask = (user: number) => request(app).post(`/api/trackers/${id}/asked-for`).set('Cookie', cookie(user));
    await ask(BEN).expect(404);
    await put({ link: `${LAMP}2` }, 'send-0002');
    expect((await undo('send-0002')).body.state).toBe('undone');
    await ask(ANN).expect(204);
    expect((await undo()).body.code).toBe('touched');
    expect(items()).toHaveLength(1);
  });

  it('an item someone else asks about can still be undone', async () => {
    await put();
    await request(app).get('/api/trackers/match').query({ url: LAMP }).set('Cookie', cookie(ANN));
    await request(app).post(`/api/trackers/${items()[0].id}/asked-for`).set('Cookie', cookie(BEN)).expect(404);
    expect((await undo()).body.state).toBe('undone');
  });

  it('leaves an item its owner changed; one put back can be undone', async () => {
    await put();
    const path = `/api/trackers/${items()[0].id}`;
    const edit = (body: object) => request(app).put(path).set('Cookie', cookie(ANN)).send(body);
    await edit({ name: 'Lamp for the hall' });
    const res = await undo();
    expect([res.status, res.body.code]).toEqual([409, 'touched']);
    expect(items()).toHaveLength(1);
    expect((await get()).body.state).toBe('added');
    await edit({ name: 'New item from shop.example' });
    expect((await undo()).body.state).toBe('undone');
    // The edit that comes after it finds no item.
    expect((await edit({ name: 'Late' })).status).toBe(404);
  });
});

describe('who may', () => {
  it('needs a key that works, alone', async () => {
    const expired = newKey(ANN, Date.now() - (APP_KEY_DAYS + 1) * 24 * HOUR);
    const revoked = newKey(ANN);
    revokeAppKey(revoked.id, ANN);
    const api = createUserApiToken(ANN, 'Other').token;
    for (const send of [put, (_b: undefined, _r: undefined, k: string) => get(REF, k), (_b: undefined, _r: undefined, k: string) => undo(REF, k)] as Array<(b: undefined, r: undefined, k: string) => request.Test>) {
      _resetTriesForTests();
      for (const bad of ['', 'nonsense', api, expired.key, revoked.key]) expect((await send(undefined, undefined, bad)).status).toBe(401);
      for (const [name, value] of [['Cookie', cookie(ANN)], ['X-API-Key', api], ['Authorization', 'Bearer x']]) {
        expect((await send(undefined, undefined, key.key).set(name, value)).status).toBe(400);
      }
    }
    expect((await request(app).put(at(REF)).set('Cookie', cookie(ANN)).send({ link: LAMP })).status).toBe(401);
    expect((await request(app).put(at(REF)).set('X-API-Key', api).send({ link: LAMP })).status).toBe(401);
    expect(items()).toEqual([]);
    expect(lines()).toBe(0);
  });

  it('reaches only what this very key added', async () => {
    await put();
    for (const other of [newKey(ANN), newKey(BEN)]) {
      expect((await get(REF, other.key)).status).toBe(404);
      expect((await undo(REF, other.key)).body.state).toBe('never_added');
    }
    expect(items()).toHaveLength(1);
    expect((await get()).body.state).toBe('added');
  });

  it('answers in its own words, never with the app\'s page', async () => {
    for (const ref of ['short', 'x'.repeat(81), 'send%2F0001', 'send.0001', 'send%200001', '%E0%A4%A']) expect((await get(ref)).status, ref).toBe(400);
    for (const r of [
      await request(app).get('/api/app/items').set('X-App-Key', key.key), await request(app).post(at(REF)).set('X-App-Key', key.key).send({}),
      await request(app).get(`${at(REF)}/more`).set('X-App-Key', key.key),
    ]) expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    const broken = await request(app).put(at(REF)).set('X-App-Key', key.key).set('Content-Type', 'application/json').send('{"link":');
    expect([broken.status, broken.body.code]).toEqual([400, 'bad_request']);
    expect((await put({ link: LAMP, more: 'x'.repeat(5000) })).status).toBe(400);
  });

  it('logs numbers only', async () => {
    await put({ link: LAMP, target: 5, currency: 'USD' });
    await get();
    await undo();
    await put({ link: 'http://shop.example/lamp' }, 'send-0002');
    await request(app).put(at(REF)).set('X-App-Key', key.key).set('Content-Type', 'application/json').send(`{"link":"${LAMP}`);
    getDb().exec('DROP TABLE app_key_adds');
    expect((await get()).status).toBe(500);
    const log = logged();
    expect(log).toContain('call answered');
    for (const secret of [key.key.slice(0, 12), REF, 'send-0002', 'shop.example/lamp', 'Weekend']) expect(log, secret).not.toContain(secret);
  });
});

describe('limits', () => {
  /** Lines as if made `hoursAgo`. */
  const fill = (n: number, hoursAgo: number, outcome = 'added', col = 'created_at') => {
    for (let i = 0; i < n; i++) {
      const id = getDb().prepare('INSERT INTO app_key_adds (app_key_id, ref, content_hash, outcome, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(key.id, `old-${outcome}-${hoursAgo}-${i}`, 'x', outcome, new Date(Date.now() - 100 * HOUR).toISOString()).lastInsertRowid;
      getDb().prepare(`UPDATE app_key_adds SET ${col} = ? WHERE id = ?`).run(new Date(Date.now() - hoursAgo * HOUR).toISOString(), id);
    }
  };

  it('allows so many adds in 24 hours, also after a restart, and always a repeat', async () => {
    await put();
    fill(ADDS_PER_DAY - 2, 23);
    fill(5, 25);
    fill(5, 1, 'never_added');
    expect((await put({ link: `${LAMP}2` }, 'send-0002')).status).toBe(201);
    app = createApp();
    const full = await put({ link: `${LAMP}3` }, 'send-0003');
    expect([full.status, full.body.code]).toEqual([429, 'daily_limit']);
    const wait = Number(full.headers['retry-after']);
    expect(wait).toBeGreaterThan(3500);
    expect(wait).toBeLessThanOrEqual(3600);
    expect((await put()).status).toBe(200);
    // Another key has its own.
    expect((await put({ link: `${LAMP}4` }, REF, newKey(BEN).key)).status).toBe(201);
  });

  it('holds when many adds come at once', async () => {
    fill(ADDS_PER_DAY - 1, 2);
    const answers = await Promise.all([1, 2, 3, 4].map(i => put({ link: `${LAMP}${i}` }, `send-000${i}`)));
    expect(answers.map(a => a.status).sort()).toEqual([201, 429, 429, 429]);
    expect(items()).toHaveLength(1);
  });

  it('allows so many undos in 24 hours, and always a repeat', async () => {
    await put();
    await put({ link: `${LAMP}2` }, 'send-0002');
    fill(UNDOS_PER_DAY - 1, 1, 'undone', 'undone_at');
    expect((await undo()).status).toBe(200);
    expect((await undo('send-0002')).status).toBe(429);
    expect((await undo('send-never')).status).toBe(429);
    expect((await undo()).status).toBe(200);
    expect(items()).toHaveLength(1);
  });

  it('allows so many calls per key', async () => {
    for (let i = 0; i < CALLS_PER_WINDOW; i++) await get();
    const over = await get();
    expect([over.status, over.body.code]).toEqual([429, 'too_many_calls']);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await get(REF, newKey(BEN).key)).status).toBe(404);
  });

  it('stops looking up keys for an address that sends bad ones, also all at once, and for no other', async () => {
    const from = (ip: string, k: string) => get(REF, k).set('X-Forwarded-For', ip);
    // Calls that work use up nothing.
    for (let i = 0; i < REFUSED_PER_WINDOW + 5; i++) expect((await from('203.0.114.20', key.key)).status).toBe(404);
    const burst = await Promise.all(Array.from({ length: REFUSED_PER_WINDOW + 10 }, () => from('203.0.114.20', 'ptak_wrong')));
    expect(burst.filter(r => r.status === 401)).toHaveLength(REFUSED_PER_WINDOW);
    const over = burst.find(r => r.status === 429)!;
    expect(over.body.code).toBe('too_many_calls');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await from('203.0.114.21', key.key)).status).toBe(404);
    expect(vi.mocked(logger.warn).mock.calls.filter(c => String(c[0]).includes('too many calls'))).toHaveLength(1);
  });

  it('forgets lines without an item after a while, never one with an item', async () => {
    await put();
    await undo('send-never');
    fill(1, 1, 'already_there');
    const later = Date.now() + (KEEP_DAYS - 1) * 24 * HOUR;
    expect(sweepAppAdds(later)).toBe(0);
    expect(sweepAppAdds(later + 48 * HOUR)).toBe(2);
    expect((await get()).body.state).toBe('added');
  });
});

describe('what an add changes elsewhere', () => {
  it('counts as activity only when it made an item; the sign-in the admin sees stays', async () => {
    getDb().prepare('INSERT INTO trackers (name, url, user_id) VALUES (?, ?, ?)').run('Mine', 'https://shop.example/mug', ANN);
    await get();
    await undo('send-never');
    await put({ link: 'https://shop.example/mug' }, 'send-there');
    await put({ link: 'http://shop.example/x' }, 'send-bad1');
    expect(lastAdd()).toBeNull();
    await put();
    expect(lastAdd()).toEqual(expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/));
    getDb().prepare('UPDATE users SET last_add_at = NULL').run();
    await put();
    await undo();
    expect(lastAdd()).toBeNull();
    expect(getDb().prepare('SELECT last_seen_at FROM users WHERE id = ?').pluck().get(ANN)).toBeNull();
  });

  it('shows its owner, and nobody else, which key added it', async () => {
    await put();
    await put({ link: LAMP }, REF, newKey(BEN).key);
    const [mine] = items();
    const own = await request(app).get(`/api/trackers/${mine.id}`).set('Cookie', cookie(ANN));
    expect(own.body.added_by).toBe('Weekend helper');
    revokeAppKey(key.id, ANN);
    const edited = await request(app).put(`/api/trackers/${mine.id}`).set('Cookie', cookie(ANN)).send({ is_wishlisted: true });
    expect(edited.body.added_by).toBe('Weekend helper');
    const plain = createTracker({ name: 'Mug', url: 'https://shop.example/mug', user_id: ANN });
    expect((await request(app).get(`/api/trackers/${plain.id}`).set('Cookie', cookie(ANN))).body.added_by).toBeNull();
    const overlap = await request(app).get(`/api/trackers/${mine.id}/overlap`).set('Cookie', cookie(ANN));
    expect(JSON.stringify(overlap.body)).not.toContain('Ben');
  });
});
