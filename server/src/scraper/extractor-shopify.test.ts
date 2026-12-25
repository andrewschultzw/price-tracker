import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./browser.js', () => ({
  fetchPageContent: vi.fn(),
}));
vi.mock('./shopify.js', () => ({
  tryShopifyProduct: vi.fn(),
}));
vi.mock('./strategies/css-selector.js', () => ({
  extractWithCssSelector: vi.fn(),
}));

import { extractPrice } from './extractor.js';
import { fetchPageContent } from './browser.js';
import { tryShopifyProduct } from './shopify.js';
import { extractWithCssSelector } from './strategies/css-selector.js';
import { ScrapeError } from './retry.js';
import { ShopifyThrottledError } from './shopify-pool.js';

const URL = 'https://shop.example/products/acme-log-splitter';
const PAGE = `<html><head><script type="application/ld+json">
  {"@type":"Product","name":"Acme Log Splitter","offers":{"@type":"Offer","price":"1349.00","priceCurrency":"USD"}}
</script></head><body></body></html>`;

describe('extractPrice: Shopify JSON first, page pipeline as fallback', () => {
  beforeEach(() => {
    vi.mocked(fetchPageContent).mockReset().mockResolvedValue({ html: PAGE, finalUrl: URL });
    vi.mocked(tryShopifyProduct).mockReset();
    vi.mocked(extractWithCssSelector).mockReset();
  });

  it('uses the Shopify result and never loads the page', async () => {
    vi.mocked(tryShopifyProduct).mockResolvedValue({
      price: 1299.99, currency: 'USD', strategy: 'shopify-json', finalUrl: URL, title: 'Acme Log Splitter',
    });
    const r = await extractPrice(URL);
    expect(r).toMatchObject({ price: 1299.99, strategy: 'shopify-json' });
    expect(fetchPageContent).not.toHaveBeenCalled();
  });

  it('a Shopify out-of-stock outcome is returned as-is', async () => {
    vi.mocked(tryShopifyProduct).mockResolvedValue({ outOfStock: true, finalUrl: URL, title: 'Acme Log Splitter' });
    const r = await extractPrice(URL);
    expect(r).toMatchObject({ outOfStock: true });
    expect(fetchPageContent).not.toHaveBeenCalled();
  });

  it('null (not Shopify, blocked, error) falls through to the page pipeline unchanged', async () => {
    vi.mocked(tryShopifyProduct).mockResolvedValue(null);
    const r = await extractPrice(URL);
    expect(fetchPageContent).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ price: 1349, strategy: 'json-ld' });
  });

  it('a page that fails is not tried again after retryUntil', async () => {
    vi.mocked(tryShopifyProduct).mockResolvedValue(null);
    vi.mocked(fetchPageContent).mockReset().mockRejectedValue(new ScrapeError('slow', true));
    await expect(extractPrice(URL, null, { retryUntil: Date.now() })).rejects.toThrow('slow');
    expect(fetchPageContent).toHaveBeenCalledTimes(1);
  });

  it('a user CSS selector still wins: it runs first, and Shopify is skipped when it finds a price', async () => {
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 42, title: 'Made-up Carbon Rod 7ft', readOnUrl: URL });
    const r = await extractPrice(URL, '.price');
    expect(r).toMatchObject({ price: 42, strategy: 'css-selector', title: 'Made-up Carbon Rod 7ft' });
    expect(tryShopifyProduct).not.toHaveBeenCalled();
  });

  it('a user CSS selector reports the page it read the price on, apart from the requested URL', async () => {
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 42, title: null, readOnUrl: 'https://made-up-landing.example/x' });
    expect(await extractPrice(URL, '.price')).toMatchObject({ finalUrl: URL, readOnUrl: 'https://made-up-landing.example/x' });
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 42, title: null, readOnUrl: null });
    expect(await extractPrice(URL, '.price')).toMatchObject({ finalUrl: URL, readOnUrl: null });
  });

  it('a user CSS selector that misses falls on to Shopify', async () => {
    vi.mocked(extractWithCssSelector).mockResolvedValue(null);
    vi.mocked(tryShopifyProduct).mockResolvedValue({
      price: 1299.99, currency: 'USD', strategy: 'shopify-json', finalUrl: URL, title: null,
    });
    const r = await extractPrice(URL, '.price');
    expect(r).toMatchObject({ strategy: 'shopify-json' });
  });

  it('a Shopify pool deferral from the JSON try reaches the caller as-is, with no page load', async () => {
    const err = new ShopifyThrottledError(Date.now() + 60_000);
    vi.mocked(tryShopifyProduct).mockRejectedValue(err);
    await expect(extractPrice(URL)).rejects.toBe(err);
    expect(fetchPageContent).not.toHaveBeenCalled();
  });

  it('a Shopify pool deferral from the page load is not retried', async () => {
    const err = new ShopifyThrottledError(Date.now() + 60_000);
    vi.mocked(tryShopifyProduct).mockResolvedValue(null);
    vi.mocked(fetchPageContent).mockReset().mockRejectedValue(err);
    await expect(extractPrice(URL)).rejects.toBe(err);
    expect(fetchPageContent).toHaveBeenCalledTimes(1);
  });
});
