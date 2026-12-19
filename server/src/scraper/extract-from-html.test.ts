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

describe('extractFromHtml on a "no longer available" page that shows other products', () => {
  const URL = 'https://shop.example/p/made-up-widget';
  const recommendations = {
    '@type': 'ItemList',
    itemListElement: [{
      '@type': 'ListItem', position: 1,
      item: { '@type': 'Product', name: 'Made-up Accessory', offers: { '@type': 'Offer', price: '3.33', availability: 'https://schema.org/OutOfStock' } },
    }],
  };
  const ld = (obj: unknown) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
  const page = (head: string, strip: string) =>
    `<html><head><title>Sorry, this item is no longer available | Made-up Store</title>${head}</head>`
    + `<body><h1>Sorry, this item is no longer available</h1><section class="recs">${strip}</section></body></html>`;
  const priceSpan = '<div class="card"><a href="/p/made-up-accessory">Made-up Accessory</a><span class="price">$3.33</span></div>';
  const plainText = '<div class="card"><a href="/p/made-up-accessory">Made-up Accessory</a> now $3.33</div>';

  it.each([['a .price span', priceSpan], ['a plain-text price', plainText]])(
    "reads no price from the recommendations' %s, and fails as no_price",
    async (_label, strip) => {
      const html = page(ld(recommendations), strip);
      await expect(extractFromHtml(html, URL)).rejects.toMatchObject({ kind: 'no_price' });
    },
  );

  it.each([['a .price span', priceSpan, 'css-patterns'], ['a plain-text price', plainText, 'regex']])(
    'without the recommendations list in JSON-LD, %s is still read (control)',
    async (_label, strip, strategy) => {
      const out = await extractFromHtml(page('', strip), URL);
      expect(out).toMatchObject({ price: 3.33, strategy });
    },
  );

  it("fails with a plain message, not the error page's name", async () => {
    await expect(extractFromHtml(page(ld(recommendations), priceSpan), URL))
      .rejects.toThrow(`This page shows only other products, not this one (${URL})`);
  });

  it("with a product of the page's own, the page reads as before", async () => {
    const own = { '@type': 'Product', name: 'Made-up Widget', offers: { '@type': 'Offer', price: '59.00', availability: 'https://schema.org/InStock' } };
    const out = await extractFromHtml(page(ld({ '@graph': [recommendations, own] }), priceSpan), URL);
    expect(out).toMatchObject({ price: 59, strategy: 'json-ld', title: 'Made-up Widget' });
  });

  it("sold-out recommendations don't make the page's own product out of stock", async () => {
    // The own Product states no stock; before, the recommendation's OutOfStock decided it.
    const own = { '@type': 'Product', name: 'Made-up Widget', offers: { '@type': 'Offer', price: '59.00' } };
    const out = await extractFromHtml(page(ld({ '@graph': [recommendations, own] }), priceSpan), URL);
    expect(out).toMatchObject({ price: 59, strategy: 'json-ld' });
  });

  it('a page that lists only itself still has its own product: the page-wide strategies read its price', async () => {
    const self = {
      '@type': 'ItemList',
      itemListElement: [{ '@type': 'ListItem', item: { '@type': 'Product', '@id': `${URL}#product`, name: 'Made-up Widget' } }],
    };
    const out = await extractFromHtml(page(ld(self), '<span class="price">$59.00</span>'), URL);
    expect(out).toMatchObject({ price: 59, strategy: 'css-patterns' });
  });

  it('a page that lists only itself, sold out, is out of stock (a healthy read, not a failure)', async () => {
    const self = {
      '@type': 'ItemList',
      itemListElement: [{ '@type': 'ListItem', item: {
        '@type': 'Product', url: URL, name: 'Made-up Widget', offers: { '@type': 'Offer', price: '59.00', availability: 'https://schema.org/OutOfStock' },
      } }],
    };
    const out = await extractFromHtml(page(ld(self), priceSpan), URL);
    expect(out).toMatchObject({ outOfStock: true });
  });

  it("a page-level og price still counts, but the error page's <title> is never its name", async () => {
    const html = page(`<meta property="og:price:amount" content="42.00">${ld(recommendations)}`, priceSpan);
    const out = await extractFromHtml(html, URL);
    expect(out).toMatchObject({ price: 42, strategy: 'opengraph', title: null });
  });

  it('microdata still runs (a page may keep its own price there), with no <title> name', async () => {
    const html = page(ld(recommendations), '<span itemprop="price" content="45.00">$45.00</span>');
    const out = await extractFromHtml(html, URL);
    expect(out).toMatchObject({ price: 45, strategy: 'microdata', title: null });
  });

  it("an out-of-stock page that lists only other products isn't named by its <title>", async () => {
    const unavailable = '<div id="availability_feature_div"><span>Currently unavailable.</span></div>';
    const out = await extractFromHtml(page(ld(recommendations), unavailable + priceSpan), URL);
    expect(out).toMatchObject({ outOfStock: true, title: null });
    // Control: without the list, the <title> names it, as before.
    expect(await extractFromHtml(page('', unavailable + priceSpan), URL))
      .toMatchObject({ outOfStock: true, title: 'Sorry, this item is no longer available' });
  });
});
