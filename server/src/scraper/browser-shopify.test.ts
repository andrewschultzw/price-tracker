import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// One fake Chromium (browser.ts keeps the launched browser for reuse); each
// test sets what its page's goto answers.
let answer: { status: number; headers: Record<string, string>; url?: string } = { status: 200, headers: {} };
const goto = vi.fn(async () => ({
  status: () => answer.status,
  headers: () => answer.headers,
  url: () => answer.url ?? 'https://x.example/',
}));
const page = {
  setDefaultTimeout: vi.fn(),
  route: vi.fn(),
  goto,
  waitForTimeout: vi.fn(),
  content: vi.fn().mockResolvedValue('<html><body>ok</body></html>'),
  url: vi.fn(() => 'https://x.example/'),
};
const fakeBrowser = {
  isConnected: () => true,
  newContext: async () => ({ newPage: async () => page, close: vi.fn().mockResolvedValue(undefined) }),
  close: vi.fn(),
};
vi.mock('playwright', () => ({ chromium: { launch: async () => fakeBrowser } }));

import { fetchPageContent, MAX_PAGE_LENGTH } from './browser.js';
import { logger } from '../logger.js';
import {
  _resetShopifyPoolForTests,
  isShopifyHost,
  markShopifyHost,
  reportShopify429,
  shopifyBackoffUntil,
  ShopifyThrottledError,
} from './shopify-pool.js';

describe('fetchPageContent and the Shopify pool', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    goto.mockClear();
    answer = { status: 200, headers: {} };
  });

  it('does not load a known Shopify store page while the pool backs off', async () => {
    markShopifyHost('shop.example');
    reportShopify429('120');
    await expect(fetchPageContent('https://shop.example/products/acme')).rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(goto).not.toHaveBeenCalled();
  });

  it('a 429 page from a known Shopify store backs off the whole pool and defers, not a failure', async () => {
    markShopifyHost('shop.example');
    answer = { status: 429, headers: { 'retry-after': '90' } };
    await expect(fetchPageContent('https://shop.example/products/acme')).rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(shopifyBackoffUntil()).not.toBeNull();
  });

  it('Shopify headers on a page teach the pool that the host is Shopify', async () => {
    answer = { status: 200, headers: { 'x-shopid': '1' } };
    await fetchPageContent('https://learned.example/products/acme');
    expect(isShopifyHost('learned.example')).toBe(true);
  });

  it('other stores are not held back by the Shopify backoff', async () => {
    reportShopify429('120');
    const r = await fetchPageContent('https://plain.example/item');
    expect(goto).toHaveBeenCalledTimes(1);
    expect(r.html).toContain('ok');
  });
});

describe('fetchPageContent reports where it read the HTML', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    answer = { status: 200, headers: {} };
    page.url.mockReset();
    vi.mocked(logger.info).mockClear();
  });

  it('a page still on the response URL is read on it', async () => {
    page.url.mockReturnValue('https://x.example/');
    const r = await fetchPageContent('https://plain.example/item');
    expect(r).toMatchObject({ finalUrl: 'https://x.example/', readOnUrl: 'https://x.example/' });
  });

  it("a page whose script only adds tracking parameters is still on the response URL's page", async () => {
    page.url.mockReturnValue('https://x.example/?utm_source=made-up');
    const r = await fetchPageContent('https://plain.example/item');
    expect(r).toMatchObject({ finalUrl: 'https://x.example/', readOnUrl: 'https://x.example/' });
  });

  it('a page a script moved after the response names no page', async () => {
    page.url.mockReturnValue('https://made-up-elsewhere.example/landing');
    const r = await fetchPageContent('https://plain.example/item');
    expect(r).toMatchObject({ finalUrl: 'https://x.example/', readOnUrl: null });
  });

  it("logs a moved page's addresses as scheme, host and path only", async () => {
    page.url.mockReturnValue('https://made-up-user:made-up-pw@made-up-elsewhere.example/signed-in?session=made-up-token#top');
    await fetchPageContent('https://plain.example/item');
    const calls = vi.mocked(logger.info).mock.calls.filter(c => c[1] === 'page_moved_before_read');
    // The response URL goes in `url`, which the logger cuts itself; `readOn` is cut here.
    expect(calls.map(c => c[0])).toEqual([{ url: 'https://x.example/', readOn: 'https://made-up-elsewhere.example/signed-in' }]);
  });

  it('a tracking parameter or #fragment a script adds during the read is not a move', async () => {
    page.url.mockReturnValueOnce('https://x.example/').mockReturnValue('https://x.example/?utm_source=made-up#reviews');
    const r = await fetchPageContent('https://plain.example/item');
    expect(r).toMatchObject({ finalUrl: 'https://x.example/', readOnUrl: 'https://x.example/' });
  });

  it('a page that comes back to the response URL while it is read names no page', async () => {
    page.url.mockReturnValueOnce('https://made-up-elsewhere.example/landing').mockReturnValue('https://x.example/');
    const r = await fetchPageContent('https://plain.example/item');
    expect(r).toMatchObject({ finalUrl: 'https://x.example/', readOnUrl: null });
  });

  // A store product page: long enough not to read as a bot check.
  const productPage = `<html><head><title>Made-up Widget</title></head><body>${'<p>Made-up details.</p>'.repeat(200)}</body></html>`;

  it("a product page that moves to the same product on another of the store's countries names no page", async () => {
    page.content.mockResolvedValueOnce(productPage);
    answer = { status: 200, headers: {}, url: 'https://www.amazon.com/dp/B0MADEUP77' };
    page.url.mockReturnValue('https://www.amazon.co.uk/dp/B0MADEUP77');
    const r = await fetchPageContent('https://www.amazon.com/dp/B0MADEUP77');
    expect(r).toMatchObject({ finalUrl: 'https://www.amazon.com/dp/B0MADEUP77', readOnUrl: null });
  });

  it('a product page that only gains its title path in the same store is still read on it', async () => {
    page.content.mockResolvedValueOnce(productPage);
    answer = { status: 200, headers: {}, url: 'https://www.amazon.co.uk/dp/B0MADEUP77' };
    page.url.mockReturnValue('https://www.amazon.co.uk/Made-Up-Widget/dp/B0MADEUP77?th=1');
    const r = await fetchPageContent('https://www.amazon.co.uk/dp/B0MADEUP77');
    expect(r).toMatchObject({ readOnUrl: 'https://www.amazon.co.uk/dp/B0MADEUP77' });
  });

  it('a page that moves while it is read names no page', async () => {
    page.url.mockReturnValueOnce('https://x.example/').mockReturnValue('https://made-up-elsewhere.example/landing');
    const r = await fetchPageContent('https://plain.example/item');
    expect(r).toMatchObject({ finalUrl: 'https://x.example/', readOnUrl: null });
  });
});

describe('fetchPageContent and very long pages', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    answer = { status: 200, headers: {} };
    page.url.mockReset().mockReturnValue('https://x.example/');
  });

  it('a page over the limit is a page that could not be loaded, and is not tried again', async () => {
    page.content.mockResolvedValueOnce('$9.99 '.padEnd(MAX_PAGE_LENGTH + 1));
    await expect(fetchPageContent('https://plain.example/item'))
      .rejects.toMatchObject({ name: 'ScrapeError', kind: 'network', retryable: false });
  });

  it('a page at the limit is read', async () => {
    page.content.mockResolvedValueOnce('$9.99 '.padEnd(MAX_PAGE_LENGTH));
    expect((await fetchPageContent('https://plain.example/item')).html).toHaveLength(MAX_PAGE_LENGTH);
  });
});
