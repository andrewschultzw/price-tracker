import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// One fake Chromium (browser.ts keeps the launched browser for reuse); each
// test sets what its page's goto answers.
let answer = { status: 200, headers: {} as Record<string, string> };
const goto = vi.fn(async () => ({
  status: () => answer.status,
  headers: () => answer.headers,
  url: () => 'https://x.example/',
}));
const page = {
  setDefaultTimeout: vi.fn(),
  route: vi.fn(),
  goto,
  waitForTimeout: vi.fn(),
  content: vi.fn().mockResolvedValue('<html><body>ok</body></html>'),
};
const fakeBrowser = {
  isConnected: () => true,
  newContext: async () => ({ newPage: async () => page, close: vi.fn().mockResolvedValue(undefined) }),
  close: vi.fn(),
};
vi.mock('playwright', () => ({ chromium: { launch: async () => fakeBrowser } }));

import { fetchPageContent } from './browser.js';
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
