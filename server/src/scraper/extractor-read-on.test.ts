import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./browser.js', () => ({
  fetchPageContent: vi.fn(),
}));
vi.mock('./ai-fallback.js', async importOriginal => {
  const real = await importOriginal<typeof import('./ai-fallback.js')>();
  return { ...real, aiFallbackExtract: vi.fn() };
});

import { extractPrice } from './extractor.js';
import { fetchPageContent } from './browser.js';
import { aiFallbackExtract } from './ai-fallback.js';

/**
 * extractPrice reports where the fetch read the HTML (readOnUrl), so the
 * scheduler keys the price on that page and not on the navigation response.
 * Made-up stores only.
 */

const PAGE_URL = 'https://shop.example/p/made-up';
const PRICED_HTML = '<html><head><meta property="og:price:amount" content="19.99"></head><body></body></html>';
const AMAZON_URL = 'https://www.amazon.com/dp/B000TEST01';
const NO_PRICE_HTML = '<html><body><main><h1>Thing</h1><b>$12.34 today</b></main></body></html>';

describe('extractPrice() passes on where the page was read', () => {
  beforeEach(() => {
    vi.mocked(fetchPageContent).mockReset();
    vi.mocked(aiFallbackExtract).mockReset();
  });

  it('a structured read carries the read-on URL, not the response URL', async () => {
    vi.mocked(fetchPageContent).mockResolvedValue({
      html: PRICED_HTML, finalUrl: PAGE_URL, readOnUrl: 'https://made-up-seller.example/landing',
    });
    const r = await extractPrice(PAGE_URL, null, { sellerId: 7 });
    expect(r).toMatchObject({ price: 19.99, finalUrl: PAGE_URL, readOnUrl: 'https://made-up-seller.example/landing' });
  });

  it('a page that moved while read carries null, not the response URL', async () => {
    vi.mocked(fetchPageContent).mockResolvedValue({ html: PRICED_HTML, finalUrl: PAGE_URL, readOnUrl: null });
    const r = await extractPrice(PAGE_URL, null, { sellerId: 7 });
    expect(r.readOnUrl).toBeNull();
  });

  it('an AI fallback read carries it too', async () => {
    vi.mocked(fetchPageContent).mockResolvedValue({ html: NO_PRICE_HTML, finalUrl: AMAZON_URL, readOnUrl: null });
    vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: true, price: 12.34, currency: 'USD' });
    const r = await extractPrice(AMAZON_URL, null, { sellerId: 7 });
    expect(r).toMatchObject({ strategy: 'ai_fallback', readOnUrl: null });
  });

  it('a fetcher that reports nothing leaves readOnUrl out, so the response URL is used', async () => {
    vi.mocked(fetchPageContent).mockResolvedValue({ html: PRICED_HTML, finalUrl: PAGE_URL });
    const r = await extractPrice(PAGE_URL, null, { sellerId: 7 });
    expect(r).not.toHaveProperty('readOnUrl');
  });
});
