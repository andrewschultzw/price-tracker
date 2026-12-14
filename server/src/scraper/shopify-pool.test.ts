import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  acquireShopifySlot,
  reportShopify429,
  reportShopifyOk,
  shopifyBackoffUntil,
  isShopifyHost,
  markShopifyHost,
  hasShopifyHeaders,
  ShopifyThrottledError,
  shopifyPoolSettings,
  _resetShopifyPoolForTests,
  noteShopifyPageResponse,
  isShopifyUrl,
} from './shopify-pool.js';
import { ScrapeError } from './retry.js';

describe('Shopify request pool', () => {
  let clock = 0;
  const sleeps: number[] = [];
  const deps = {
    now: () => clock,
    sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
  };

  beforeEach(() => {
    _resetShopifyPoolForTests();
    clock = 1_000_000;
    sleeps.length = 0;
  });

  it('the defaults: 5s gap, 1 min base backoff, 1 h cap', () => {
    expect(shopifyPoolSettings()).toEqual({ minGapMs: 5000, backoffBaseMs: 60_000, backoffMaxMs: 3_600_000 });
  });

  it('spaces requests at least the minimum gap apart, across all Shopify hosts', async () => {
    await acquireShopifySlot(deps);
    await acquireShopifySlot(deps);
    await acquireShopifySlot(deps);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it('concurrent callers reserve distinct slots (no two requests share one)', async () => {
    // All three ask at the same instant: the first goes now, the others
    // wait one and two gaps.
    const waits: number[] = [];
    const frozen = { now: () => 1_000_000, sleep: async (ms: number) => { waits.push(ms); } };
    await Promise.all([acquireShopifySlot(frozen), acquireShopifySlot(frozen), acquireShopifySlot(frozen)]);
    expect(waits.sort((a, b) => a - b)).toEqual([5000, 10_000]);
  });

  it('a 429 with Retry-After backs off the whole pool for exactly that long', async () => {
    reportShopify429('120', clock);
    expect(shopifyBackoffUntil(clock)).toBe(clock + 120_000);
    await expect(acquireShopifySlot(deps)).rejects.toBeInstanceOf(ShopifyThrottledError);
    clock += 120_000;
    expect(shopifyBackoffUntil(clock)).toBeNull();
    await expect(acquireShopifySlot(deps)).resolves.toBeUndefined();
  });

  it('without Retry-After, a 429 right after each backoff doubles it (capped); a success resets it', () => {
    let t = clock;
    const expected = [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000];
    for (const ms of expected) {
      reportShopify429(null, t);
      expect(shopifyBackoffUntil(t)).toBe(t + ms);
      t += ms; // the backoff ends; the next request is limited again
    }
    reportShopifyOk(t);
    reportShopify429(null, t);
    expect(shopifyBackoffUntil(t)).toBe(t + 60_000);
  });

  it('429s from requests already in flight during a backoff are one event, not more strikes', () => {
    reportShopify429(null, clock);           // 60s
    reportShopify429(null, clock + 2000);    // in-flight stragglers
    reportShopify429(null, clock + 4000);
    expect(shopifyBackoffUntil(clock)).toBe(clock + 60_000);
    reportShopify429(null, clock + 60_000);  // limited again after it: 120s, not 480s
    expect(shopifyBackoffUntil(clock + 60_000)).toBe(clock + 180_000);
  });

  it('a success that lands during a backoff does not reset the exponent', () => {
    reportShopify429(null, clock);           // 60s
    reportShopifyOk(clock + 1000);           // a straggler that got through
    reportShopify429(null, clock + 60_000);
    expect(shopifyBackoffUntil(clock + 60_000)).toBe(clock + 180_000);
  });

  it('invalid or non-positive settings fall back to the defaults (the pool is never switched off)', async () => {
    const { config } = await import('../config.js');
    const saved = { ...config };
    try {
      Object.assign(config, { shopifyMinGapMs: NaN, shopifyBackoffBaseMs: 0, shopifyBackoffMaxMs: -5 });
      expect(shopifyPoolSettings()).toEqual({ minGapMs: 5000, backoffBaseMs: 60_000, backoffMaxMs: 3_600_000 });
    } finally {
      Object.assign(config, saved);
    }
  });

  it('an absurd Retry-After is capped; a later 429 never shortens a longer backoff', () => {
    reportShopify429('999999', clock);
    expect(shopifyBackoffUntil(clock)).toBe(clock + 3_600_000);
    reportShopify429('5', clock);
    expect(shopifyBackoffUntil(clock)).toBe(clock + 3_600_000);
  });

  it('a 429 that lands while a caller waits out the gap stops that caller', async () => {
    await acquireShopifySlot(deps);
    const slowSleep = async (ms: number) => { reportShopify429('60', clock); clock += ms; };
    await expect(acquireShopifySlot({ now: deps.now, sleep: slowSleep })).rejects.toBeInstanceOf(ShopifyThrottledError);
  });

  it('ShopifyThrottledError is a non-retryable ScrapeError with a plain message and an ISO instant', () => {
    const until = Date.UTC(2026, 0, 2, 15, 41, 20);
    const err = new ShopifyThrottledError(until);
    expect(err).toBeInstanceOf(ScrapeError);
    expect(err.retryable).toBe(false);
    expect(err.until).toBe(until);
    // A stored message mustn't go stale, so it names an instant (rounded up to
    // the minute) that each viewer sees in their own time zone.
    expect(err.retryAt).toBe('2026-01-02T15:42:00Z');
    expect(err.message).toBe("Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z.");
  });

  it('learns Shopify hosts, ignoring www.', () => {
    expect(isShopifyHost('shop.example')).toBe(false);
    markShopifyHost('www.shop.example');
    expect(isShopifyHost('shop.example')).toBe(true);
    expect(isShopifyHost('WWW.SHOP.EXAMPLE')).toBe(true);
  });

  it('recognises Shopify storefront headers', () => {
    expect(hasShopifyHeaders({ 'x-shopid': '123' })).toBe(true);
    expect(hasShopifyHeaders({ 'x-sorting-hat-shopid': '123' })).toBe(true);
    expect(hasShopifyHeaders({ 'powered-by': 'Shopify' })).toBe(true);
    expect(hasShopifyHeaders({ server: 'cloudflare' })).toBe(false);
    expect(hasShopifyHeaders({})).toBe(false);
  });

  it('isShopifyUrl: a known host, any path; invalid URLs are false', () => {
    markShopifyHost('shop.example');
    expect(isShopifyUrl('https://www.shop.example/collections/all')).toBe(true);
    expect(isShopifyUrl('https://other.example/products/x')).toBe(false);
    expect(isShopifyUrl('not a url')).toBe(false);
  });

  describe('noteShopifyPageResponse (page loads)', () => {
    it('learns Shopify from the page headers', () => {
      noteShopifyPageResponse('https://shop.example/products/x', 200, { 'x-shopid': '1' }, clock);
      expect(isShopifyHost('shop.example')).toBe(true);
    });

    it('a 429 from a known Shopify store backs off the pool and throws', () => {
      markShopifyHost('shop.example');
      expect(() => noteShopifyPageResponse('https://shop.example/products/x', 429, { 'retry-after': '90' }, clock))
        .toThrow(ShopifyThrottledError);
      expect(shopifyBackoffUntil(clock)).toBe(clock + 90_000);
    });

    it('a 429 from a store not known as Shopify leaves the pool alone', () => {
      expect(() => noteShopifyPageResponse('https://plain.example/item', 429, {}, clock)).not.toThrow();
      expect(shopifyBackoffUntil(clock)).toBeNull();
    });

    it('a success resets the exponent; other errors are left to the normal handling', () => {
      markShopifyHost('shop.example');
      reportShopify429(null, clock); // 60s
      noteShopifyPageResponse('https://shop.example/x', 200, {}, clock);
      reportShopify429(null, clock); // 60s again, not 120s
      expect(shopifyBackoffUntil(clock)).toBe(clock + 60_000);
      expect(() => noteShopifyPageResponse('https://shop.example/x', 404, {}, clock)).not.toThrow();
    });
  });
});
