import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./browser.js', () => ({
  fetchPageContent: vi.fn(),
}));
vi.mock('./ai-fallback.js', async importOriginal => {
  const real = await importOriginal<typeof import('./ai-fallback.js')>();
  return { ...real, aiFallbackExtract: vi.fn() };
});

import { extractPrice } from './extractor.js';
import { ScrapeError } from './retry.js';
import { fetchPageContent } from './browser.js';
import { aiFallbackExtract } from './ai-fallback.js';

// No JSON-LD, microdata, og:price or known price class; the Amazon host
// also skips the page-wide regex, so every deterministic strategy fails.
const NO_PRICE_HTML = '<html><head><title>Thing</title></head><body><main><h1>Thing</h1><b>$12.34 today</b></main></body></html>';
const URL = 'https://www.amazon.com/dp/B000TEST01';

async function rejection(p: Promise<unknown>): Promise<ScrapeError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ScrapeError);
    return err as ScrapeError;
  }
  throw new Error('expected a rejection');
}

describe('extractPrice() and the AI fallback', () => {
  beforeEach(() => {
    vi.mocked(fetchPageContent).mockReset();
    vi.mocked(aiFallbackExtract).mockReset();
    vi.mocked(fetchPageContent).mockResolvedValue({ html: NO_PRICE_HTML, finalUrl: URL });
  });

  it('uses an accepted AI price, marked as ai_fallback, only after every strategy failed', async () => {
    vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: true, price: 12.34, currency: 'USD' });
    const r = await extractPrice(URL, null, { sellerId: 7 });
    expect(r).toMatchObject({ price: 12.34, strategy: 'ai_fallback', finalUrl: URL });
    expect(vi.mocked(aiFallbackExtract)).toHaveBeenCalledWith(NO_PRICE_HTML, URL, 7);
  });

  it("passes on the model's currency code as modelCurrency, null when it gave none", async () => {
    vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: true, price: 12.34, currency: 'EUR' });
    expect(await extractPrice(URL, null, { sellerId: 7 })).toMatchObject({ modelCurrency: 'EUR' });
    vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: true, price: 12.34, currency: null });
    expect(await extractPrice(URL, null, { sellerId: 7 })).toMatchObject({ currency: 'USD', modelCurrency: null });
  });

  it('never calls the model when a deterministic strategy finds the price', async () => {
    vi.mocked(fetchPageContent).mockResolvedValue({
      html: '<html><head><meta property="og:price:amount" content="19.99"></head><body></body></html>',
      finalUrl: 'https://shop.example.com/p',
    });
    const r = await extractPrice('https://shop.example.com/p', null, { sellerId: 7 });
    expect(r).toMatchObject({ price: 19.99 });
    expect(vi.mocked(aiFallbackExtract)).not.toHaveBeenCalled();
  });

  it('fails exactly as before (same message, no_price) when the fallback does not run', async () => {
    vi.mocked(aiFallbackExtract).mockResolvedValue(null);
    const err = await rejection(extractPrice(URL, null, { sellerId: 7 }));
    expect(err.message).toContain('Amazon page rendered without a recognizable price block');
    expect(err.kind).toBe('no_price');
  });

  it('lets the model page kind set failure_kind when it rejects the page', async () => {
    vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: false, pageKind: 'listing_gone', reason: 'x' });
    expect((await rejection(extractPrice(URL, null, { sellerId: 7 }))).kind).toBe('listing_gone');

    vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: false, pageKind: 'captcha', reason: 'x' });
    expect((await rejection(extractPrice(URL, null, { sellerId: 7 }))).kind).toBe('captcha');
  });

  it('non-Amazon no-price pages throw a no_price ScrapeError with the old message', async () => {
    vi.mocked(fetchPageContent).mockResolvedValue({
      html: '<html><body><p>nothing priced here</p></body></html>',
      finalUrl: 'https://shop.example.com/p',
    });
    vi.mocked(aiFallbackExtract).mockResolvedValue(null);
    const err = await rejection(extractPrice('https://shop.example.com/p'));
    expect(err.message).toBe('Could not extract price from https://shop.example.com/p');
    expect(err.kind).toBe('no_price');
    // No seller id (test-scrape): passed through as undefined.
    expect(vi.mocked(aiFallbackExtract)).toHaveBeenCalledWith(expect.any(String), 'https://shop.example.com/p', undefined);
  });

  describe('on a page whose JSON-LD lists only other products', () => {
    const recs = '{"@type":"ItemList","itemListElement":[{"@type":"ListItem","item":{"@type":"Product","name":"Made-up Accessory","offers":{"@type":"Offer","price":"3.33"}}}]}';
    beforeEach(() => {
      vi.mocked(fetchPageContent).mockResolvedValue({
        html: `<html><head><title>Sorry, gone</title><script type="application/ld+json">${recs}</script></head>`
          + '<body><span class="price">$3.33</span> Made-up Widget, now 59.00</body></html>',
        finalUrl: 'https://shop.example.com/p',
      });
    });

    it('the model still gets the last word (a product page whose own price only it reads), titled from markup only', async () => {
      vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: true, price: 59, currency: 'USD' });
      const r = await extractPrice('https://shop.example.com/p', null, { sellerId: 7 });
      expect(r).toMatchObject({ price: 59, strategy: 'ai_fallback', title: null });
    });

    it("the model's page kind sets the failure kind (a removed listing)", async () => {
      vi.mocked(aiFallbackExtract).mockResolvedValue({ accepted: false, pageKind: 'listing_gone', reason: 'x' });
      const err = await rejection(extractPrice('https://shop.example.com/p', null, { sellerId: 7 }));
      expect(err.kind).toBe('listing_gone');
      expect(err.message).toBe('This page shows only other products, not this one (https://shop.example.com/p)');
    });

    it('with no answer from the model it fails as no_price', async () => {
      vi.mocked(aiFallbackExtract).mockResolvedValue(null);
      const err = await rejection(extractPrice('https://shop.example.com/p', null, { sellerId: 7 }));
      expect(err.kind).toBe('no_price');
    });
  });
});
