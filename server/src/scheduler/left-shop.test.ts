import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import dns from 'dns';
import net from 'net';

vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

/**
 * A fake Chromium. `redirects`: where the store sends the browser on. `moves`:
 * where the page's own script takes it, and when: while the app waits, or
 * while it reads the page. Nothing here leaves this machine.
 */
const web = vi.hoisted(() => ({
  redirects: {} as Record<string, string>,
  moves: {} as Record<string, { to: string; while: 'waiting' | 'reading' }>,
  loads: 0,
}));
vi.mock('playwright', () => ({
  chromium: {
    launch: async () => ({
      isConnected: () => true,
      close: async () => {},
      newContext: async () => {
        let at = '';
        const move = (when: string) => { if (web.moves[at]?.while === when) at = web.moves[at].to; };
        return {
          close: async () => {},
          newPage: async () => ({
            setDefaultTimeout: () => {},
            route: async () => {},
            waitForTimeout: async () => move('waiting'),
            url: () => at,
            $: async () => ({ textContent: async () => { move('reading'); return '$20.00'; } }),
            content: async () => {
              move('reading');
              return `<html><head><title>Lamp</title><script type="application/ld+json">${JSON.stringify({
                '@type': 'Product', name: 'Lamp', offers: { '@type': 'Offer', price: '20.00', priceCurrency: 'USD', availability: 'https://schema.org/InStock' },
              })}</script></head><body>Lamp $20.00 ${'A lamp. '.repeat(500)}</body></html>`; // long enough not to look like a robot check
            },
            goto: async (first: string) => {
              web.loads++;
              at = first;
              while (web.redirects[at]) at = web.redirects[at];
              const landed = at;
              return { status: () => 200, headers: () => ({}), url: () => landed, text: async () => '' };
            },
          }),
        };
      },
    }),
  },
}));

import { addItem, lookUp } from '../app-keys/adds.js';
import { createAppKey, type AppKeyRef } from '../app-keys/keys.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { addTrackerUrl, getTrackerById, getTrackerUrlById, getTrackerUrlsForTracker, replaceTrackerUrl, updateTracker } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { _stopEgressProxyForTests } from '../net/egress-proxy.js';
import { checkTrackerUrl } from './cron.js';

// Made-up shops only.
const LAMP = 'https://shop.example/lamp';
const ELSEWHERE = 'https://elsewhere.example/other';
let key: AppKeyRef;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(Buffer.alloc(32, 7).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('ann@household.example', 'h', 'Ann')").run();
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, _o: unknown, cb: (...a: unknown[]) => void) =>
    cb(null, [{ address: host === 'localhost' || net.isIP(host) ? '127.0.0.1' : '203.0.114.10', family: 4 }])) as typeof dns.lookup);
  const made = createAppKey(1, 'Helper');
  if (!made.ok) throw new Error('no key');
  key = { id: made.summary.id, userId: 1 };
  Object.assign(web, { redirects: {}, moves: {}, loads: 0 });
});
afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});
afterAll(() => _stopEgressProxyForTests());

async function add(link = LAMP) {
  const a = await addItem(key, 'send-0001', { link, target: null, currency: null });
  if ('refused' in a || a.item.state !== 'added') throw new Error('no item');
  return { id: a.item.item_id, store: getTrackerUrlsForTracker(a.item.item_id)[0].id };
}
const reads = () => getDb().prepare('SELECT COUNT(*) FROM price_history').pluck().get();
const look = () => { const a = lookUp(key, 'send-0001'); return 'refused' in a ? null : a.item; };

describe('a link another app sent that leads to another shop', () => {
  const leads: Array<[string, () => void]> = [
    ['the store sends us there', () => { web.redirects[LAMP] = ELSEWHERE; }],
    ['it sends us there and a script goes back', () => { web.redirects[LAMP] = ELSEWHERE; web.moves[ELSEWHERE] = { to: LAMP, while: 'waiting' }; }],
    ['a script does while we wait', () => { web.moves[LAMP] = { to: ELSEWHERE, while: 'waiting' }; }],
    ['a script does while we wait, and goes back while we read', () => { web.moves[LAMP] = { to: ELSEWHERE, while: 'waiting' }; web.moves[ELSEWHERE] = { to: LAMP, while: 'reading' }; }],
    ['a script does while we read', () => { web.moves[LAMP] = { to: ELSEWHERE, while: 'reading' }; }],
  ];
  describe.each([['the page', null], ["the owner's own selector", '.price']])('read by %s', (_how, selector) => {
    it.each(leads)('%s: nothing is read, and the reason is there', async (_what, lead) => {
      const { id, store } = await add();
      if (selector) updateTracker(id, { css_selector: selector }, 1);
      lead();
      await checkTrackerUrl(store);
      expect(web.loads).toBe(1); // and it isn't tried again at once
      expect(reads()).toBe(0);
      expect(getTrackerById(id)).toMatchObject({ last_price: null, threshold_price: null });
      expect(getTrackerUrlById(store)).toMatchObject({ failure_kind: 'no_price', last_error: 'That link left the shop.' });
      expect(look()).toMatchObject({ reading: 'cant_read', reason: 'left_shop', price: null });
    });

    it('is asked at every read, not only the first', async () => {
      const { id, store } = await add();
      if (selector) updateTracker(id, { css_selector: selector }, 1);
      await checkTrackerUrl(store);
      expect([reads(), look()]).toEqual([1, expect.objectContaining({ reading: 'read', price: 20 })]);
      web.redirects[LAMP] = ELSEWHERE;
      await checkTrackerUrl(store);
      expect([reads(), look()]).toEqual([1, expect.objectContaining({ reading: 'cant_read', reason: 'left_shop' })]);
    });

    it("the owner's own link and store may lead anywhere", async () => {
      const { id, store } = await add();
      if (selector) updateTracker(id, { css_selector: selector }, 1);
      const theirs = 'https://third.example/lamp';
      web.redirects[theirs] = ELSEWHERE;
      const other = addTrackerUrl(id, theirs);
      await checkTrackerUrl(other.id);
      expect(getTrackerUrlById(other.id)).toMatchObject({ failure_kind: null, last_price: 20 });
      getDb().prepare('DELETE FROM tracker_urls WHERE id = ?').run(other.id);
      replaceTrackerUrl(getTrackerUrlById(store)!, theirs, 'new', { own: [], back: null });
      const [now] = getTrackerUrlsForTracker(id);
      expect(now.url).toBe(theirs);
      await checkTrackerUrl(now.id);
      expect(getTrackerUrlById(now.id)).toMatchObject({ failure_kind: null, last_price: 20 });
    });
  });

  it.each([
    ['https://shop.example/lamp', 'https://www.shop.example/lamp-2'],
    ['https://www.shop.example/lamp', 'https://m.shop.example/lamp'],
    ['https://amzn.to/abc', 'https://www.amazon.co.uk/dp/B0TESTAAAA'],
    ['https://a.co/d/abc', 'https://www.amazon.com/dp/B0TESTAAAA'],
  ])('%s to %s is the same shop, and is read', async (from, to) => {
    web.redirects[from] = to;
    const { store } = await add(from);
    await checkTrackerUrl(store);
    expect(getTrackerUrlById(store)).toMatchObject({ failure_kind: null, last_price: 20 });
  });
});
