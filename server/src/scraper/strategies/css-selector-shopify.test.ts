import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const createContext = vi.fn();
vi.mock('../browser.js', () => ({
  createContext: () => createContext(),
  closeContextSafely: (c: { close(): Promise<void> }) => c.close(),
}));

import { extractWithCssSelector } from './css-selector.js';
import {
  _resetShopifyPoolForTests,
  markShopifyHost,
  reportShopify429,
  shopifyBackoffUntil,
  ShopifyThrottledError,
} from '../shopify-pool.js';

/** A fake Playwright context whose one page answers goto with `status`. */
function fakeContext(status: number, headers: Record<string, string> = {}) {
  const page = {
    route: vi.fn(),
    goto: vi.fn().mockResolvedValue({ status: () => status, headers: () => headers }),
    waitForTimeout: vi.fn(),
    $: vi.fn().mockResolvedValue({ textContent: async () => '$12.34' }),
  };
  return { newPage: async () => page, close: vi.fn() };
}

describe('extractWithCssSelector and the Shopify pool', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    createContext.mockReset();
  });

  it('a known Shopify store is not loaded while the pool backs off', async () => {
    markShopifyHost('shop.example');
    reportShopify429('120');
    await expect(extractWithCssSelector('https://shop.example/products/a', '.price'))
      .rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(createContext).not.toHaveBeenCalled();
  });

  it('a 429 page from a known Shopify store backs off the pool and defers (not a selector miss)', async () => {
    markShopifyHost('shop.example');
    createContext.mockResolvedValue(fakeContext(429, { 'retry-after': '60' }));
    await expect(extractWithCssSelector('https://shop.example/products/a', '.price'))
      .rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(shopifyBackoffUntil()).not.toBeNull();
  });

  it('an ordinary page still reads the selector', async () => {
    createContext.mockResolvedValue(fakeContext(200));
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).toBe(12.34);
  });
});
