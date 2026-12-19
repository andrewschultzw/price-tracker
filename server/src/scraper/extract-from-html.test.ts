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

describe('extractFromHtml: a page of its own next to a JSON-LD recommendations list', () => {
  const URL = 'https://shop.example/p/made-up-widget';
  const ld = (obj: unknown) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
  const offer = (price: string) => ({ '@type': 'Offer', price, priceCurrency: 'USD', availability: 'https://schema.org/InStock' });
  const recList = {
    '@type': 'ItemList', name: 'You may also like',
    itemListElement: [{ '@type': 'ListItem', position: 1, item: { '@type': 'Product', name: 'Made-up Accessory', url: 'https://shop.example/p/made-up-accessory', offers: offer('3.33') } }],
  };
  const recStrip = '<section class="recs"><div class="card"><a href="/p/made-up-accessory">Made-up Accessory</a><span class="price">$3.33</span></div></section>';
  const own = '<h1>Made-up Widget</h1><div class="product-price"><span class="price">$24.99</span></div>';
  const page = (title: string, head: string, body: string) =>
    `<html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
  const ownPage = (head: string, body = own + recStrip) => page('Made-up Widget | Made-up Store', head, body);
  const sorryPage = (head: string) => page('Sorry, this item is no longer available', head, '<h1>Sorry</h1>' + recStrip);

  it.each([
    ['a Book with no offers', { '@type': 'Book', name: 'Made-up Novel', isbn: '0000000000' }],
    ['a Car with no offers', { '@type': 'Car', name: 'Made-up Car' }],
    ['a Vehicle', { '@type': 'Vehicle', name: 'Made-up Van' }],
    ['a lowercase "product"', { '@type': 'product', name: 'Made-up Widget' }],
    ['a prefixed, lowercase type', { '@type': 'http://schema.org/videogame', name: 'Made-up Game' }],
  ])('%s is the page\'s own: its visible price reads', async (_label, entity) => {
    const out = await extractFromHtml(ownPage(ld(entity) + ld(recList)), URL);
    expect(out).toMatchObject({ price: 24.99, strategy: 'css-patterns', title: 'Made-up Widget' });
  });

  it("the page's own variants (?variant=) listed in an ItemList name the page", async () => {
    const variants = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', position: 1, item: { '@type': 'Product', url: `${URL}?variant=1`, name: 'Made-up Widget Blue', offers: offer('24.99') } }] };
    expect(await extractFromHtml(ownPage(ld(variants), own), URL)).toMatchObject({ price: 24.99, strategy: 'css-patterns' });
    // Another product's page is still another product, query or not.
    const other = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: { '@type': 'Product', url: 'https://shop.example/p/made-up-accessory?variant=1', offers: offer('3.33') } }] };
    await expect(extractFromHtml(sorryPage(ld(other)), URL)).rejects.toMatchObject({ kind: 'no_price' });
  });

  it("a store's app-promo block (SoftwareApplication) doesn't stop a soft-404 being flagged", async () => {
    const app = { '@type': 'SoftwareApplication', name: 'Made-up Store App', operatingSystem: 'iOS' };
    await expect(extractFromHtml(sorryPage(ld(app) + ld(recList)), URL)).rejects.toMatchObject({ kind: 'no_price' });
  });

  it('a Book or a Car under the recommendation keys is another product: a soft-404 of them is caught', async () => {
    const books = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: { '@type': 'Book', name: 'Made-up Sequel' } }, { '@type': 'Car', name: 'Made-up Car' }] };
    await expect(extractFromHtml(sorryPage(ld(books)), URL)).rejects.toMatchObject({ kind: 'no_price' });
  });

  // Left flagged on purpose: any rule that reads these reopens a soft-404 of the same shape.
  it('a page whose only own JSON-LD is a WebPage stays flagged: a soft-404 page carries a WebPage too', async () => {
    await expect(extractFromHtml(ownPage(ld({ '@type': 'WebPage', name: 'Made-up Widget' }) + ld(recList)), URL))
      .rejects.toMatchObject({ kind: 'no_price' });
    // The soft-404 twin (a site template's WebPage on every page) must stay caught.
    await expect(extractFromHtml(sorryPage(ld({ '@type': 'WebPage', name: 'Sorry, this item is no longer available' }) + ld(recList)), URL))
      .rejects.toMatchObject({ kind: 'no_price' });
  });

  it('an own Product named only by a fragment @id in an ItemList stays flagged: a recommendation can carry one too', async () => {
    const ownByFragment = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', position: 1, item: { '@type': 'Product', '@id': '#product', name: 'Made-up Widget' } }] };
    await expect(extractFromHtml(ownPage(ld(ownByFragment), own), URL)).rejects.toMatchObject({ kind: 'no_price' });
    const recByFragment = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', '@id': '#rec-1', item: { '@type': 'Product', '@id': '#rec-1-p', name: 'Made-up Accessory' } }] };
    await expect(extractFromHtml(sorryPage(ld(recByFragment)), URL)).rejects.toMatchObject({ kind: 'no_price' });
  });

  describe("on a flagged page, only Amazon's own price block reads, on Amazon", () => {
    const amazonUrl = 'https://www.amazon.com/dp/B000000001';
    const container = '<div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">$19.99</span></span></div>';
    const carousel = '<div class="carousel"><span class="a-offscreen">$3.33</span></div>';

    it('the main-price container, even after a carousel price', async () => {
      const html = page('Amazon.com: Made-up Widget', ld(recList), '<span id="productTitle">Made-up Widget</span>' + carousel + container);
      expect(await extractFromHtml(html, amazonUrl)).toMatchObject({ price: 19.99, strategy: 'css-patterns' });
    });

    it('the "price to pay" label', async () => {
      const html = page('Amazon.com: Made-up Widget', ld(recList),
        '<span id="apex-pricetopay-accessibility-label" class="aok-offscreen"> $21.50 </span><span class="a-offscreen">$3.33</span>');
      expect(await extractFromHtml(html, amazonUrl)).toMatchObject({ price: 21.5, strategy: 'css-patterns' });
    });

    it('on an Amazon link that redirected off Amazon (the host only on the requested URL)', async () => {
      const html = page('Amazon.com: Made-up Widget', ld(recList), carousel + container);
      expect(await extractFromHtml(html, 'https://made-up-redirect.example/x', { requestedUrl: amazonUrl }))
        .toMatchObject({ price: 19.99, strategy: 'css-patterns' });
    });

    it('on a link that redirected to Amazon (the host only on the final URL)', async () => {
      const html = page('Amazon.com: Made-up Widget', ld(recList), carousel + container);
      expect(await extractFromHtml(html, amazonUrl, { requestedUrl: 'https://made-up-redirect.example/x' }))
        .toMatchObject({ price: 19.99, strategy: 'css-patterns' });
    });

    it("no container: the page-wide .a-offscreen (a carousel's) is not read", async () => {
      const html = page('Amazon.com: Made-up Widget', ld(recList), carousel);
      await expect(extractFromHtml(html, amazonUrl)).rejects.toMatchObject({ kind: 'no_price' });
    });

    it("Amazon's markup on another store's page is not read", async () => {
      const html = page('Sorry', ld(recList), container + recStrip);
      await expect(extractFromHtml(html, URL)).rejects.toMatchObject({ kind: 'no_price' });
    });

    it("a Best Buy soft-404's recommendation card, with the hero price's classes, is not read", async () => {
      const card = '<li class="sku-item"><div class="priceView-hero-price priceView-customer-price"><span aria-hidden="true">$3.33</span></div></li>';
      const html = page('Sorry - Best Buy', ld(recList), '<h1>Sorry</h1>' + card);
      await expect(extractFromHtml(html, 'https://www.bestbuy.com/site/made-up-widget/0000001.p')).rejects.toMatchObject({ kind: 'no_price' });
    });

    it("a Target soft-404's recommendation card, with the product price's data-test, is not read", async () => {
      const card = '<div data-test="product-card"><span data-test="product-price">$3.33</span></div>';
      const html = page('Sorry : Target', ld(recList), '<h1>Sorry</h1>' + card);
      await expect(extractFromHtml(html, 'https://www.target.com/p/made-up-widget/-/A-00000001')).rejects.toMatchObject({ kind: 'no_price' });
    });
  });

  it('only a product or a list entry naming this page is its own: a WebPage naming it holds a recommendation still', async () => {
    const nested = { '@type': 'ItemList', itemListElement: [{ '@type': 'WebPage', url: URL, about: { '@type': 'Product', name: 'Made-up Accessory', offers: offer('3.33') } }] };
    await expect(extractFromHtml(sorryPage(ld(nested)), URL)).rejects.toMatchObject({ kind: 'no_price' });
  });

  it.each([
    ['the requested URL, after a redirect', 'https://shop.example/go/made-up-widget'],
    ['the final URL', URL],
  ])("an own Product in the list naming %s is the page's own", async (_label, named) => {
    const list = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: { '@type': 'Product', url: named, name: 'Made-up Widget' } }] };
    const out = await extractFromHtml(ownPage(ld(list), own), URL, { requestedUrl: 'https://shop.example/go/made-up-widget' });
    expect(out).toMatchObject({ price: 24.99, strategy: 'css-patterns' });
  });
});
