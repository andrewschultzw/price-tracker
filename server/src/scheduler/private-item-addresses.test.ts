import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import dns from 'dns';
import net from 'net';
import request from 'supertest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/**
 * A fake Chromium: it opens a page hop by hop. With a proxy (public
 * addresses only) it asks the app's own proxy for each hop, as Chromium does;
 * a hop to one of `open` hosts is taken as reached, so nothing here leaves
 * this machine.
 */
const web = vi.hoisted(() => ({ redirects: {} as Record<string, string>, open: new Set<string>(), loaded: [] as string[] }));
vi.mock('playwright', () => ({
  chromium: {
    launch: async () => ({
      isConnected: () => true,
      close: async () => {},
      newContext: async (opts: { proxy?: { server: string; username: string; password: string } }) => {
        let at = '';
        return {
          close: async () => {},
          newPage: async () => ({
            setDefaultTimeout: () => {},
            route: async () => {},
            waitForTimeout: async () => {},
            url: () => at,
            content: async () => `<html><head><title>Lamp</title><script type="application/ld+json">${JSON.stringify({
              '@type': 'Product', name: 'Lamp', offers: { '@type': 'Offer', price: '20.00', priceCurrency: 'USD', availability: 'https://schema.org/InStock' },
            })}</script></head><body>Lamp $20.00</body></html>`,
            goto: async (first: string) => {
              for (at = first; ; at = web.redirects[at]) {
                const host = new URL(at).hostname;
                if (opts.proxy && !web.open.has(host) && !(await allowedBy(opts.proxy, new URL(at)))) {
                  throw new Error(`page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at ${at}`);
                }
                web.loaded.push(at);
                if (!web.redirects[at]) break;
              }
              return { status: () => 200, headers: () => ({}), url: () => at, text: async () => '' };
            },
          }),
        };
      },
    }),
  },
}));
async function allowedBy(proxy: { server: string; username: string; password: string }, url: URL): Promise<boolean> {
  const p = new URL(proxy.server);
  const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
  const target = `${url.hostname}:${url.port || 443}`;
  return new Promise((resolve, reject) => {
    const s = net.connect(Number(p.port), p.hostname, () =>
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`));
    s.once('data', d => { s.destroy(); resolve(d.toString().split('\r\n')[0].includes(' 200 ')); });
    s.on('error', reject);
  });
}

import { createApp } from '../app.js';
import { createAppKey } from '../app-keys/keys.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { FAILED_BY_HAND_NOTE } from '../db/counting.js';
import { createTracker, getTrackerUrlById, getTrackerUrlsForTracker } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { _stopEgressProxyForTests } from '../net/egress-proxy.js';
import { _resetPreviewsForTests, rememberPreview } from '../scraper/preview-cache.js';
import { enqueueSellerCheck } from './cron.js';

// Made-up hosts. Only an admin may have a page inside opened, and only for an
// item they added themselves.
const SHOP = 'https://shop.example/lamp';
const MOVED = 'https://moved.example/lamp';
const INSIDE = 'https://10.0.0.8/lamp';
let names: Record<string, string>;
let app: ReturnType<typeof createApp>;
let admin: number;
let cookie: string;

beforeEach(() => {
  _resetPreviewsForTests(); // kept by item id, and each test starts at 1 again
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  admin = Number(db.prepare("INSERT INTO users (email, password_hash, display_name, role) VALUES ('ann@household.example', 'h', 'Ann', 'admin')").run().lastInsertRowid);
  cookie = `access_token=${sessionToken({ userId: admin, email: 'ann@household.example', role: 'admin' })}`;
  app = createApp();
  names = { 'shop.example': '203.0.114.10', 'moved.example': '203.0.114.11' };
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, _o: unknown, cb: (...a: unknown[]) => void) => {
    const address = net.isIP(host) ? host : names[host];
    if (address) cb(null, [{ address, family: 4 }]);
    else cb(Object.assign(new Error(`no ${host}`), { code: 'ENOTFOUND' }));
  }) as typeof dns.lookup);
  web.redirects = { [MOVED]: INSIDE };
  web.open = new Set(['shop.example', 'moved.example']);
  web.loaded = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});
afterAll(() => _stopEgressProxyForTests());

function item(isPrivate: boolean, url: string) {
  const key = createAppKey(admin, 'Helper');
  if (!key.ok) throw new Error('no key');
  const t = createTracker({ name: 'Lamp', url, user_id: admin, app_key_id: isPrivate ? key.summary.id : null });
  return { id: t.id, store: getTrackerUrlsForTracker(t.id)[0].id };
}
const post = (path: string, body: object = {}) => request(app).post(`/api/trackers${path}`).set('Cookie', cookie).send(body);
const inside = () => web.loaded.filter(u => u.includes('10.0.0.8') || u.includes('turned.example'));

describe("an admin's private item is only read from public addresses", () => {
  const ways: Array<[string, (i: { id: number; store: number }) => Promise<unknown>]> = [
    ['a scheduled check', i => enqueueSellerCheck(i.store)],
    ['a check by hand', i => post(`/${i.id}/check`).then(r => expect(r.status).toBe(200))],
  ];
  for (const [way, check] of ways) {
    it.each([
      ['an address inside', INSIDE], ['a link that leads inside', MOVED], ['a name that now points inside', 'https://turned.example/lamp'],
    ])(`${way}: %s`, async (_, url) => {
      names['turned.example'] = '10.0.0.8';
      const marked = item(true, url);
      await check(marked);
      // A failed check by hand leaves only a note (cron.ts).
      expect(getTrackerUrlById(marked.store)).toMatchObject(way === 'a scheduled check'
        ? { failure_kind: 'not_allowed', last_price: null }
        : { last_error: FAILED_BY_HAND_NOTE, last_price: null });
      expect(inside()).toEqual([]);
      // The same item added by the admin is read as ever.
      const own = item(false, url);
      await check(own);
      expect(getTrackerUrlById(own.store)).toMatchObject({ failure_kind: null, last_price: 20 });
      expect(inside()).not.toEqual([]);
    });
  }

  it('is read as usual at a public address', async () => {
    const marked = item(true, SHOP);
    await enqueueSellerCheck(marked.store);
    expect(getTrackerUrlById(marked.store)).toMatchObject({ failure_kind: null, last_price: 20 });
  });

  it('a store added: an address inside is refused, one that leads inside is not read', async () => {
    const marked = item(true, SHOP);
    expect((await post(`/${marked.id}/urls`, { url: INSIDE })).status).toBe(400);
    expect((await post(`/${marked.id}/urls`, { url: MOVED })).status).toBe(201);
    expect(getTrackerUrlsForTracker(marked.id)[1]).toMatchObject({ failure_kind: 'not_allowed', last_price: null });
    expect(inside()).toEqual([]);
    const own = item(false, SHOP);
    expect((await post(`/${own.id}/urls`, { url: INSIDE })).status).toBe(201);
    expect(getTrackerUrlsForTracker(own.id)[1].last_price).toBe(20);
  });

  it('a link changed: the same, for the look at the new page and for the change', async () => {
    const marked = item(true, SHOP);
    const own = item(false, SHOP);
    const seen = { name: 'Lamp', price: 20, currency: 'USD', url: MOVED };
    for (const step of ['link/check', 'link']) {
      const send = (i: { id: number; store: number }, url: string) => post(`/${i.id}/urls/${i.store}/${step}`, { url, condition: 'new', seen });
      expect((await send(marked, INSIDE)).status).toBe(400);
      const led = await send(marked, MOVED);
      expect(led.status).toBe(422);
      expect(led.body.kind).toBe('not_allowed');
      expect(inside()).toEqual([]);
      expect(getTrackerUrlById(marked.store)!.url).toBe(SHOP);
      expect((await send(own, MOVED)).status).toBe(200);
      web.loaded = [];
    }
  });

  it("never takes over what the same admin's preview or other item read", async () => {
    // One load, read under the admin's rule, kept for this address.
    rememberPreview(admin, MOVED, null, { price: 20, currency: 'USD', strategy: 'json-ld', finalUrl: INSIDE, title: 'Lamp' } as never);
    const own = item(false, SHOP);
    const marked = item(true, SHOP);
    expect((await post(`/${own.id}/urls/${own.store}/link/check`, { url: MOVED, condition: 'new' })).status).toBe(200);
    web.loaded = [];
    const led = await post(`/${marked.id}/urls/${marked.store}/link`, { url: MOVED, condition: 'new', seen: null });
    expect(led.body).toMatchObject({ kind: 'not_allowed' });
    const added = await post(`/${marked.id}/urls`, { url: MOVED });
    expect(added.status).toBe(201);
    expect(getTrackerUrlsForTracker(marked.id)[1].last_price).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) FROM price_history WHERE tracker_id = ?').pluck().get(marked.id)).toBe(0);
    expect(inside()).toEqual([]);
  });

  it('two checks at the same moment, one under each rule, keep to their own', async () => {
    const marked = item(true, MOVED);
    const own = item(false, MOVED);
    await Promise.all([enqueueSellerCheck(own.store), enqueueSellerCheck(marked.store)]);
    expect(getTrackerUrlById(own.store)!.last_price).toBe(20);
    expect(getTrackerUrlById(marked.store)).toMatchObject({ failure_kind: 'not_allowed', last_price: null });
  });
});
