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
import { logger } from '../../logger.js';
import {
  _resetShopifyPoolForTests,
  markShopifyHost,
  reportShopify429,
  shopifyBackoffUntil,
  ShopifyThrottledError,
} from '../shopify-pool.js';

const PRODUCT_HTML = `<html><head><title>Made-up Rod | Made-up Store</title>
<script type="application/ld+json">{"@type":"Product","name":"Made-up Carbon Rod 7ft"}</script>
</head><body><span class="price">$12.34</span></body></html>`;

/** A fake Playwright context whose one page answers goto with `status`. */
function fakeContext(
  status: number,
  headers: Record<string, string> = {},
  content: () => Promise<string> = async () => PRODUCT_HTML,
  element: unknown = { textContent: async () => '$12.34' },
  url: () => string = () => 'https://plain.example/item',
) {
  const page = {
    route: vi.fn(),
    goto: vi.fn().mockResolvedValue({ status: () => status, headers: () => headers }),
    waitForTimeout: vi.fn(),
    $: vi.fn().mockResolvedValue(element),
    content: vi.fn(content),
    url: vi.fn(url),
  };
  return { newPage: async () => page, close: vi.fn(), page };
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
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toMatchObject({ price: 12.34 });
  });
});

describe('extractWithCssSelector reads the product title from the same page', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    createContext.mockReset();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
  });

  it('returns the page title next to the price, with one page load', async () => {
    const ctx = fakeContext(200);
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: 'Made-up Carbon Rod 7ft' });
    expect(createContext).toHaveBeenCalledTimes(1);
    expect(ctx.page.goto).toHaveBeenCalledTimes(1);
  });

  it('a selector miss reads no title and returns null', async () => {
    const ctx = fakeContext(200, {}, undefined, null);
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).toBeNull();
    expect(ctx.page.content).not.toHaveBeenCalled();
  });

  it('a page that navigated after the price was read gives no title, keeps the price', async () => {
    const urls = ['https://plain.example/item', 'https://plain.example/region-picker'];
    const ctx = fakeContext(200, {}, undefined, undefined, () => urls.shift() ?? 'https://plain.example/region-picker');
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null });
  });

  it('a page with no usable title gives a null title and keeps the price', async () => {
    createContext.mockResolvedValue(fakeContext(200, {}, async () => '<html><body>$12.34</body></html>'));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null });
  });

  it('a failed title read keeps the price and logs a warning', async () => {
    createContext.mockResolvedValue(fakeContext(200, {}, async () => { throw new Error('made-up page closed'); }));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0][1]).toBe('CSS selector page title read failed');
    expect(logger.error).not.toHaveBeenCalled();
  });
});
