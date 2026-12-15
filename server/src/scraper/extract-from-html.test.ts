import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractFromHtml, isOutOfStock } from './extractor.js';
import { ScrapeError } from './retry.js';

// A made-up page with the structure of a Home Depot product page: a
// server-rendered JSON-LD Product (price 42.97), an Apollo cache, a store
// block, and a store-card promo ("Pay $17.97 after $25 OFF") that the
// page-wide regex mistakes for the price. Every value is invented.
const HD = readFileSync(join(__dirname, 'strategies/__fixtures__/homedepot-pip-madeup.html'), 'utf-8');
const HD_URL = 'https://www.homedepot.com/p/Example-10-pc-Hex-Bit-Set-00-00-0000/100000001';
const withoutJsonLd = HD.replace(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/g, '');

describe('extractFromHtml', () => {
  it('reads the JSON-LD price from HTML it is handed (no fetch)', async () => {
    const out = await extractFromHtml(HD, HD_URL);
    expect(isOutOfStock(out)).toBe(false);
    if (isOutOfStock(out)) return;
    expect(out.price).toBe(42.97);
    expect(out.strategy).toBe('json-ld');
    expect(out.finalUrl).toBe(HD_URL);
  });

  it('never takes the page-wide regex price on Home Depot (store-card promo copy)', async () => {
    await expect(extractFromHtml(withoutJsonLd, HD_URL)).rejects.toMatchObject({ kind: 'no_price' });
    await expect(extractFromHtml(withoutJsonLd, HD_URL)).rejects.toBeInstanceOf(ScrapeError);
  });

  it('still uses the regex fallback on other stores', async () => {
    const out = await extractFromHtml(withoutJsonLd, 'https://shop.example/p/1');
    if (isOutOfStock(out)) throw new Error('unexpected out of stock');
    expect(out.strategy).toBe('regex');
  });

  it('checks the requested URL too, before a redirect resolves', async () => {
    await expect(
      extractFromHtml(withoutJsonLd, 'https://redirect.example/x', { requestedUrl: HD_URL }),
    ).rejects.toMatchObject({ kind: 'no_price' });
  });
});
