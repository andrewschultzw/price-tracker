import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  shopifyProductRef,
  tryShopifyProduct,
  _resetShopifyCacheForTests,
  SHOPIFY_NEGATIVE_CACHE_MS,
  usesShopifyPool,
  type ShopifyDeps,
} from './shopify.js';
import { isOutOfStock, type ExtractionResult } from './extractor.js';
import {
  _resetShopifyPoolForTests,
  isShopifyHost,
  markShopifyHost,
  reportShopify429,
  shopifyBackoffUntil,
  ShopifyThrottledError,
} from './shopify-pool.js';

// The pool's gap wait is a no-op here unless a test records it.
const run = (url: string, deps: ShopifyDeps = {}) => tryShopifyProduct(url, { sleep: async () => {}, ...deps });

// A made-up Shopify /products/<handle>.js payload (prices in cents).
function product(overrides: Record<string, unknown> = {}) {
  return {
    id: 111,
    title: 'Acme Log Splitter',
    handle: 'acme-log-splitter',
    available: true,
    variants: [
      { id: 501, title: 'Default Title', price: 129999, available: true },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/javascript; charset=utf-8', ...headers },
  });
}

const URL = 'https://shop.example/products/acme-log-splitter';

describe('shopifyProductRef', () => {
  it.each([
    ['https://shop.example/products/acme-log-splitter', 'acme-log-splitter', null],
    ['https://shop.example/products/acme-log-splitter/', 'acme-log-splitter', null],
    ['https://shop.example/products/acme-log-splitter?variant=502', 'acme-log-splitter', '502'],
    ['https://shop.example/collections/tools/products/acme-log-splitter', 'acme-log-splitter', null],
    ['https://shop.example/en-ca/products/acme-log-splitter#reviews', 'acme-log-splitter', null],
  ])('%s → handle %s, variant %s', (url, handle, variant) => {
    const ref = shopifyProductRef(url)!;
    expect(ref.origin).toBe('https://shop.example');
    expect(ref.handle).toBe(handle);
    expect(ref.variantId).toBe(variant);
  });

  it.each([
    'https://shop.example/p/acme-log-splitter',
    'https://shop.example/products',
    'https://shop.example/products/',
    'https://shop.example/products/acme.js',
    'https://shop.example/products/acme/reviews',
    'ftp://shop.example/products/acme',
    'not a url',
  ])('not a product URL: %s', (url) => {
    expect(shopifyProductRef(url)).toBeNull();
  });

  it('ignores a non-numeric variant parameter', () => {
    expect(shopifyProductRef(`${URL}?variant=abc`)!.variantId).toBeNull();
  });
});

describe('tryShopifyProduct', () => {
  beforeEach(() => {
    _resetShopifyCacheForTests();
    _resetShopifyPoolForTests();
  });

  it('fetches <origin>/products/<handle>.js once and returns the price in dollars', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product()));
    const r = await run(URL, { fetchFn }) as ExtractionResult;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0][0]).toBe('https://shop.example/products/acme-log-splitter.js');
    expect(r.price).toBe(1299.99);
    expect(r.currency).toBe('USD');
    expect(r.strategy).toBe('shopify-json');
    expect(r.finalUrl).toBe(URL);
    expect(r.title).toBe('Acme Log Splitter');
  });

  it('picks the ?variant= in the URL', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product({
      variants: [
        { id: 501, title: 'Small', price: 10000, available: true },
        { id: 502, title: 'Large', price: 15000, available: true },
      ],
    })));
    const r = await run(`${URL}?variant=502`, { fetchFn }) as ExtractionResult;
    expect(r.price).toBe(150);
    expect(r.title).toBe('Acme Log Splitter - Large');
  });

  it('otherwise the first available variant', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product({
      variants: [
        { id: 501, title: 'Small', price: 10000, available: false },
        { id: 502, title: 'Large', price: 15000, available: true },
      ],
    })));
    const r = await run(URL, { fetchFn }) as ExtractionResult;
    expect(r.price).toBe(150);
  });

  it('a ?variant= the product no longer has → null (use the page), not another variant\'s price', async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(product()));
    expect(await run(`${URL}?variant=999`, { fetchFn, now: 0 })).toBeNull();
    // Not a verdict on the host: the next check asks again.
    await run(`${URL}?variant=999`, { fetchFn, now: 60_000 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('a 429 backoff runs from when the answer came, not from when the call began', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const fetchFn = vi.fn().mockImplementation(async () => {
        vi.setSystemTime(1_008_000); // the slot wait and the request took 8s
        return new Response('local_rate_limited', { status: 429, headers: { 'retry-after': '5' } });
      });
      await expect(run(URL, { fetchFn })).rejects.toBeInstanceOf(ShopifyThrottledError);
      expect(shopifyBackoffUntil(1_008_000)).toBe(1_013_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a body that fails mid-read → null, and the host is not cached as not-Shopify', async () => {
    const broken = () => {
      const res = new Response('{"id":');
      Object.defineProperty(res, 'text', { value: () => Promise.reject(new Error('aborted')) });
      return res;
    };
    const fetchFn = vi.fn().mockImplementation(async () => broken());
    expect(await run(URL, { fetchFn, now: 0 })).toBeNull();
    await run(URL, { fetchFn, now: 60_000 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('the chosen variant sold out → an out-of-stock outcome', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product({
      available: false,
      variants: [{ id: 501, title: 'Default Title', price: 129999, available: false }],
    })));
    const r = await run(URL, { fetchFn });
    expect(r && isOutOfStock(r)).toBe(true);
  });

  it('a sold-out ?variant= is out of stock even when another variant is available', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product({
      variants: [
        { id: 501, title: 'Small', price: 10000, available: true },
        { id: 502, title: 'Large', price: 15000, available: false },
      ],
    })));
    const r = await run(`${URL}?variant=502`, { fetchFn });
    expect(r && isOutOfStock(r)).toBe(true);
  });

  it.each([
    ['404', () => new Response('Not Found', { status: 404 })],
    ['HTML page', () => new Response('<html>shop</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['wrong JSON shape', () => jsonResponse({ hello: 'world' })],
    ['no variants', () => jsonResponse(product({ variants: [] }))],
    ['price not an integer', () => jsonResponse(product({ variants: [{ id: 1, title: 'x', price: '12.00', available: true }] }))],
  ])('%s → null (fall through), and the host is not asked again for a day', async (_label, make) => {
    const fetchFn = vi.fn().mockImplementation(async () => make());
    expect(await run(URL, { fetchFn, now: 0 })).toBeNull();
    expect(await run(URL, { fetchFn, now: SHOPIFY_NEGATIVE_CACHE_MS - 1 })).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    // After the day, it tries again.
    await run(URL, { fetchFn, now: SHOPIFY_NEGATIVE_CACHE_MS });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('a 429 marks the host Shopify, backs off the whole pool, and defers (throws) instead of falling to the page', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('local_rate_limited', {
      status: 429, headers: { 'retry-after': '60' },
    }));
    await expect(run(URL, { fetchFn, now: 0 })).rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(isShopifyHost('shop.example')).toBe(true);
    expect(shopifyBackoffUntil(0)).toBe(60_000);

    // During the backoff: this store is deferred with no request at all…
    await expect(run(URL, { fetchFn, now: 59_000 })).rejects.toBeInstanceOf(ShopifyThrottledError);
    // …and so is a product URL on a store not known yet (after a restart none
    // is), rather than falling through to a page load mid-backoff.
    await expect(run('https://other.example/products/widget', { fetchFn, now: 59_000 }))
      .rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // After it, requests resume.
    fetchFn.mockResolvedValue(jsonResponse(product()));
    expect(await run(URL, { fetchFn, now: 60_000 })).not.toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('a store known not to be Shopify is not held back by a Shopify backoff', async () => {
    const notShop = vi.fn().mockImplementation(async () => new Response('Not Found', { status: 404 }));
    expect(await run('https://plain.example/products/widget', { fetchFn: notShop, now: 0 })).toBeNull();
    reportShopify429('600', 1000);
    expect(await run('https://plain.example/products/widget', { fetchFn: notShop, now: 2000 })).toBeNull();
    expect(notShop).toHaveBeenCalledTimes(1);
  });

  it('usesShopifyPool: known Shopify hosts and product URLs not known to be non-Shopify', async () => {
    expect(usesShopifyPool('https://new.example/products/a', 0)).toBe(true);
    expect(usesShopifyPool('https://new.example/collections/all', 0)).toBe(false);
    markShopifyHost('new.example');
    expect(usesShopifyPool('https://new.example/collections/all', 0)).toBe(true);
    const notShop = vi.fn().mockImplementation(async () => new Response('Not Found', { status: 404 }));
    await run('https://plain.example/products/widget', { fetchFn: notShop, now: 0 });
    expect(usesShopifyPool('https://plain.example/products/widget', 1000)).toBe(false);
    expect(usesShopifyPool('https://plain.example/products/widget', SHOPIFY_NEGATIVE_CACHE_MS)).toBe(true);
  });

  it('a 403 → null (use the page); this host backs off 10 minutes by default, capped at an hour', async () => {
    const f403 = vi.fn().mockResolvedValue(new Response('no', { status: 403 }));
    expect(await run(URL, { fetchFn: f403, now: 0 })).toBeNull();
    await run(URL, { fetchFn: f403, now: 10 * 60_000 - 1 });
    expect(f403).toHaveBeenCalledTimes(1);
    await run(URL, { fetchFn: f403, now: 10 * 60_000 });
    expect(f403).toHaveBeenCalledTimes(2);
    // A 403 is one store's choice, not Shopify's edge: the pool is untouched.
    expect(shopifyBackoffUntil(10 * 60_000)).toBeNull();

    _resetShopifyCacheForTests();
    const fHuge = vi.fn().mockResolvedValue(new Response('no', { status: 403, headers: { 'retry-after': '999999' } }));
    await run(URL, { fetchFn: fHuge, now: 0 });
    await run(URL, { fetchFn: fHuge, now: 60 * 60_000 });
    expect(fHuge).toHaveBeenCalledTimes(2);
  });

  it('waits for the pool gap between requests', async () => {
    const waits: number[] = [];
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(product()));
    const sleep = async (ms: number) => { waits.push(ms); };
    await run(URL, { fetchFn, now: 1000, sleep });
    await run(URL, { fetchFn, now: 1000, sleep });
    expect(waits).toEqual([5000]);
  });

  it('a valid product JSON marks the host as Shopify', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product()));
    await run(URL, { fetchFn });
    expect(isShopifyHost('shop.example')).toBe(true);
  });

  it('a 404 from a known Shopify store is about the product: the host is not skipped for a day', async () => {
    const fetchFn = vi.fn().mockImplementation(async () =>
      new Response('Not Found', { status: 404, headers: { 'x-shopid': '1' } }));
    expect(await run(URL, { fetchFn, now: 0 })).toBeNull();
    expect(isShopifyHost('shop.example')).toBe(true);
    await run(URL, { fetchFn, now: 60_000 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('a network error or timeout → null, not cached (may be transient)', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    expect(await run(URL, { fetchFn, now: 0 })).toBeNull();
    await run(URL, { fetchFn, now: 1 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('a non-product URL makes no request at all', async () => {
    const fetchFn = vi.fn();
    expect(await run('https://shop.example/p/123', { fetchFn })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a price outside the sanity range → null', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product({
      variants: [{ id: 501, title: 'Default Title', price: 0, available: true }],
    })));
    expect(await run(URL, { fetchFn })).toBeNull();
  });

  it('sends a browser user agent and asks for JSON, with a timeout signal', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(product()));
    await run(URL, { fetchFn });
    const init = fetchFn.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('user-agent')).toMatch(/Mozilla/);
    expect(headers.get('accept')).toMatch(/json/);
    expect(init.signal).toBeDefined();
  });

  it('a redirect to another host is not trusted', async () => {
    const res = jsonResponse(product());
    Object.defineProperty(res, 'url', { value: 'https://elsewhere.example/products/acme-log-splitter.js' });
    const fetchFn = vi.fn().mockResolvedValue(res);
    expect(await run(URL, { fetchFn })).toBeNull();
  });
});

describe("the store's condition label", () => {
  const REFURB = { id: 1, title: 'Refurbished', price: 21600, available: true };
  const NEW = { id: 2, title: 'New', price: 24900, available: true };
  const read = (variants: unknown[], condition?: ShopifyDeps['condition'], q = '') =>
    run(URL + q, { condition, fetchFn: vi.fn().mockResolvedValue(jsonResponse(product({ variants }))) });
  beforeEach(() => { _resetShopifyCacheForTests(); _resetShopifyPoolForTests(); });

  it('picks the variant that fits it, and says what was read before', async () => {
    expect(await read([REFURB, NEW])).toMatchObject({ price: 249, otherOfferPrice: 216 });
    expect(await read([NEW, REFURB], 'refurb')).toMatchObject({ price: 216, otherOfferPrice: 249 });
    expect(await read([NEW, REFURB])).not.toHaveProperty('otherOfferPrice');
  });

  it('new sold out with refurbished in stock is out of stock for a new store', async () => {
    expect(isOutOfStock((await read([{ ...NEW, available: false }, REFURB]))!)).toBe(true);
  });

  it('a link that names its variant is read as linked, whatever the label', async () => {
    expect(await read([REFURB, NEW], 'new', '?variant=1')).toMatchObject({ price: 216 });
  });

  it('only refurbished ones: read as before', async () => {
    expect(await read([REFURB], 'new')).toMatchObject({ price: 216 });
  });
});
