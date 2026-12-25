import { describe, it, expect } from 'vitest';
import { extractFromJsonLd, jsonLdHasOnlyOtherProducts } from './jsonld.js';

function wrap(ld: object | object[]): string {
  return `<html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head></html>`;
}

describe('extractFromJsonLd', () => {
  it('extracts price from a direct Offer', () => {
    const html = wrap({ '@type': 'Offer', price: '19.99' });
    expect(extractFromJsonLd(html)).toBe(19.99);
  });

  it('extracts price from a Product with nested offers', () => {
    const html = wrap({
      '@type': 'Product',
      name: 'Widget',
      offers: { '@type': 'Offer', price: 49.5 },
    });
    expect(extractFromJsonLd(html)).toBe(49.5);
  });

  it('extracts lowPrice from AggregateOffer', () => {
    const html = wrap({ '@type': 'AggregateOffer', lowPrice: '100', highPrice: '200' });
    expect(extractFromJsonLd(html)).toBe(100);
  });

  it('walks @graph arrays', () => {
    const html = wrap({
      '@graph': [
        { '@type': 'Organization', name: 'Test Co' },
        { '@type': 'Product', offers: { '@type': 'Offer', price: '74.99' } },
      ],
    });
    expect(extractFromJsonLd(html)).toBe(74.99);
  });

  it('recurses into deeply nested structures', () => {
    const html = wrap({
      mainEntity: {
        productGroup: {
          offers: { '@type': 'Offer', price: '5.00' },
        },
      },
    });
    expect(extractFromJsonLd(html)).toBe(5);
  });

  it.each(['offers', '@graph', 'mainEntity'])('reads nested offers and other parts once: %s', key => {
    const nested = (inner: unknown) => {
      let data = inner;
      for (let i = 0; i < 200; i++) data = { '@type': 'Product', [key]: i % 2 ? [data] : data };
      return `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
    };
    expect(extractFromJsonLd(nested({ '@type': 'Product', name: 'Lamp' }))).toBeNull();
    expect(extractFromJsonLd(nested({ '@type': 'Offer', price: '45.00' }), 'new')).toBe(45);
  });

  it('takes a product\'s offers before @graph, and @graph before the rest', () => {
    const offer = (price: string) => ({ '@type': 'Offer', price });
    const ld = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
    const parts = { extra: offer('1.00'), '@graph': [offer('2.00')], offers: offer('3.00') };
    expect(extractFromJsonLd(ld({ '@type': 'Product', ...parts }))).toBe(3);
    expect(extractFromJsonLd(ld({ '@type': 'WebPage', ...parts }))).toBe(2);
    expect(extractFromJsonLd(ld({ '@type': 'Product', ...parts, '@graph': [], offers: [] }))).toBe(1);
  });

  it('ignores invalid JSON blocks and moves on', () => {
    const html = `
      <script type="application/ld+json">{ not valid json </script>
      <script type="application/ld+json">${JSON.stringify({ '@type': 'Offer', price: '42.00' })}</script>
    `;
    expect(extractFromJsonLd(html)).toBe(42);
  });

  it('returns null when no JSON-LD script tags are present', () => {
    expect(extractFromJsonLd('<html><body>no scripts here</body></html>')).toBeNull();
  });

  it('returns null when JSON-LD exists but contains no price', () => {
    const html = wrap({ '@type': 'Article', headline: 'Not a product' });
    expect(extractFromJsonLd(html)).toBeNull();
  });

  it('rejects zero and negative prices', () => {
    expect(extractFromJsonLd(wrap({ '@type': 'Offer', price: '0' }))).toBeNull();
    expect(extractFromJsonLd(wrap({ '@type': 'Offer', price: '-10' }))).toBeNull();
  });

  describe('other products on the page are not its price', () => {
    const recommended = { '@type': 'Product', name: 'Made-up Accessory', offers: { '@type': 'Offer', price: '9.99' } };

    it('the page\'s own Product wins over a recommendations list placed before it', () => {
      const html = wrap({
        '@graph': [
          { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', position: 1, item: recommended }] },
          { '@type': 'Product', name: 'Made-up Widget', offers: { '@type': 'Offer', price: '129.00' } },
        ],
      });
      expect(extractFromJsonLd(html)).toBe(129);
    });

    it('a page whose only priced Product is in a recommendations list has no JSON-LD price', () => {
      // A "no longer available" page that still lists other products.
      const html = wrap({
        '@type': 'ItemList',
        itemListElement: [{ '@type': 'ListItem', position: 1, item: recommended }],
      });
      expect(extractFromJsonLd(html)).toBeNull();
    });

    it("an Offer with no price of its own takes none from its add-ons", () => {
      const html = wrap({
        '@type': 'Product', name: 'Made-up Widget',
        offers: { '@type': 'Offer', addOn: { '@type': 'Offer', price: '4.99' } },
      });
      expect(extractFromJsonLd(html)).toBeNull();
    });

    it.each(['isRelatedTo', 'isSimilarTo', 'isAccessoryOrSparePartFor', 'isConsumableFor'])(
      'a Product with no price of its own takes none from %s',
      (key) => {
        const html = wrap({ '@type': 'Product', name: 'Made-up Widget', [key]: [recommended] });
        expect(extractFromJsonLd(html)).toBeNull();
      },
    );

    it('the page\'s own Product under mainEntity is still read', () => {
      const html = wrap({
        '@type': 'WebPage',
        mainEntity: { '@type': 'Product', offers: { '@type': 'Offer', price: '64.50' }, isRelatedTo: [recommended] },
      });
      expect(extractFromJsonLd(html)).toBe(64.5);
    });

    it('keeps walking after a skipped key: the own Product under a later mainEntity is still read', () => {
      const html = wrap({
        '@type': 'WebPage',
        isRelatedTo: [recommended],
        mainEntity: { '@type': 'Product', offers: { '@type': 'Offer', price: '64.50' } },
      });
      expect(extractFromJsonLd(html)).toBe(64.5);
    });
  });
});

describe('jsonLdHasOnlyOtherProducts', () => {
  const recommended = { '@type': 'Product', name: 'Made-up Accessory', offers: { '@type': 'Offer', price: '9.99' } };

  it('a page whose JSON-LD lists only other products has none of its own', () => {
    expect(jsonLdHasOnlyOtherProducts(wrap({
      '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', position: 1, item: recommended }],
    }))).toBe(true);
    expect(jsonLdHasOnlyOtherProducts(wrap({ '@type': 'WebPage', isRelatedTo: [recommended] }))).toBe(true);
  });

  it("isn't flagged when any JSON-LD script doesn't parse: it may hold the page's own product", () => {
    const recs = wrap({ '@type': 'WebPage', isRelatedTo: [recommended] });
    const broken = '<script type="application/ld+json">{"@type":"Product","description":"two\nlines"}</script>';
    expect(jsonLdHasOnlyOtherProducts(broken + recs)).toBe(false);
    expect(jsonLdHasOnlyOtherProducts(recs + broken)).toBe(false);
  });

  it("a product under those keys that names this page (url or @id) is the page's own", () => {
    const self = { '@type': 'Product', '@id': 'https://shop.example/p/made-up-widget#product', name: 'Made-up Widget' };
    const html = wrap({ '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: self }] });
    expect(jsonLdHasOnlyOtherProducts(html, ['https://www.shop.example/p/made-up-widget?ref=made-up'])).toBe(false);
    const byUrl = wrap({ '@type': 'WebPage', isRelatedTo: [{ ...recommended, url: 'https://shop.example/p/made-up-widget' }] });
    expect(jsonLdHasOnlyOtherProducts(byUrl, ['https://shop.example/p/made-up-widget'])).toBe(false);
    // Another page's product stays other.
    expect(jsonLdHasOnlyOtherProducts(html, ['https://shop.example/p/another-made-up-thing'])).toBe(true);
  });

  it('the page may be named on the list entry, or by a URL relative to the page', () => {
    const page = ['https://shop.example/p/made-up-widget'];
    const onEntry = wrap({
      '@type': 'ItemList',
      itemListElement: [{ '@type': 'ListItem', url: 'https://shop.example/p/made-up-widget', item: { '@type': 'Product', name: 'Made-up Widget' } }],
    });
    expect(jsonLdHasOnlyOtherProducts(onEntry, page)).toBe(false);
    const relative = wrap({ '@type': 'WebPage', isRelatedTo: [{ ...recommended, url: '/p/made-up-widget' }] });
    expect(jsonLdHasOnlyOtherProducts(relative, page)).toBe(false);
    // A relative URL of another page stays other.
    expect(jsonLdHasOnlyOtherProducts(wrap({ '@type': 'WebPage', isRelatedTo: [{ ...recommended, url: '/p/other' }] }), page)).toBe(true);
  });

  it("a fragment-only id is local to the document: it doesn't name the page", () => {
    const page = ['https://shop.example/p/made-up-widget'];
    for (const id of ['#rec-1', '#', ' #product-2']) {
      const onProduct = wrap({ '@type': 'WebPage', isRelatedTo: [{ ...recommended, '@id': id }] });
      expect(jsonLdHasOnlyOtherProducts(onProduct, page)).toBe(true);
      const onEntry = wrap({ '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', '@id': id, item: recommended }] });
      expect(jsonLdHasOnlyOtherProducts(onEntry, page)).toBe(true);
    }
  });

  it('empty offers (null, an empty list) make nothing a product', () => {
    const recs = { '@type': 'WebPage', isRelatedTo: [recommended] };
    for (const offers of [null, [], {}]) {
      expect(jsonLdHasOnlyOtherProducts(wrap(recs) + wrap({ '@type': 'Organization', name: 'Made-up Store', offers }))).toBe(true);
    }
    expect(jsonLdHasOnlyOtherProducts(wrap(recs) + wrap({ '@type': 'Organization', offers: [{ price: '1' }] }))).toBe(false);
  });

  it("a breadcrumb list is neither the page's product nor another one", () => {
    const crumbs = {
      '@type': 'BreadcrumbList',
      itemListElement: [{ '@type': 'ListItem', position: 2, item: { '@type': 'Product', '@id': 'https://shop.example/p/x', name: 'Made-up Widget' } }],
    };
    expect(jsonLdHasOnlyOtherProducts(wrap(crumbs))).toBe(false);
    expect(jsonLdHasOnlyOtherProducts(wrap(crumbs) + wrap({ '@type': 'WebPage', isRelatedTo: [recommended] }))).toBe(true);
  });

  it("any product or offer outside those keys is the page's own, whatever product type it has", () => {
    const list = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: recommended }] };
    for (const own of [
      { '@type': 'Product', name: 'Made-up Widget' },
      { '@type': ['Product', 'Thing'], name: 'Made-up Widget' },
      { '@type': 'ProductGroup', name: 'Made-up Widget Family' },
      { '@type': 'ProductModel', name: 'Made-up Widget Mk2' },
      { '@type': 'IndividualProduct', name: 'Made-up Widget No. 7' },
      { '@type': 'Offer', price: '20' },
      { '@type': 'AggregateOffer', lowPrice: '20' },
      { '@type': 'http://schema.org/Product', name: 'Made-up Widget' },
      { '@type': 'https://schema.org/Offer', price: '20' },
      { '@type': 'schema:Product', name: 'Made-up Widget' },
      // Any type that carries offers: a Book, or a page with offers on it.
      { '@type': 'Book', name: 'Made-up Novel', offers: { price: '20' } },
      { '@type': 'WebPage', offers: { price: '20' } },
    ]) {
      expect(jsonLdHasOnlyOtherProducts(wrap({ '@graph': [list, own] }))).toBe(false);
      // Also in a separate script.
      expect(jsonLdHasOnlyOtherProducts(wrap(list) + wrap(own))).toBe(false);
    }
  });

  it('a Product with its own related products is the page\'s own', () => {
    expect(jsonLdHasOnlyOtherProducts(wrap({ '@type': 'Product', name: 'Made-up Widget', isRelatedTo: [recommended] }))).toBe(false);
  });

  it('JSON-LD without products (a breadcrumb list, an organization), none at all, or broken: not flagged', () => {
    const breadcrumbs = wrap({
      '@type': 'BreadcrumbList',
      itemListElement: [{ '@type': 'ListItem', position: 1, item: { '@id': 'https://shop.example/c', name: 'Made-up Rods' } }],
    });
    expect(jsonLdHasOnlyOtherProducts(breadcrumbs)).toBe(false);
    expect(jsonLdHasOnlyOtherProducts(wrap({ '@type': 'Organization', name: 'Made-up Store' }))).toBe(false);
    expect(jsonLdHasOnlyOtherProducts('<html><body>no structured data</body></html>')).toBe(false);
    expect(jsonLdHasOnlyOtherProducts('<script type="application/ld+json">{broken</script>')).toBe(false);
  });
});

describe('extractFromJsonLd (more)', () => {

  it('handles a top-level array of objects', () => {
    const html = wrap([
      { '@type': 'Organization' },
      { '@type': 'Offer', price: '25' },
    ]);
    expect(extractFromJsonLd(html)).toBe(25);
  });
});

describe("a list entry that names the page, by the page's address", () => {
  const listing = (url: string) => '<script type="application/ld+json">'
    + JSON.stringify({ itemListElement: [{ '@type': 'Product', url, offers: { '@type': 'Offer', price: 5 } }] }) + '</script>';
  const long = (n: number) => `https://shop.example/p/${'a'.repeat(n)}`;

  it('is the page itself, whatever the queries', () => {
    const query = `?q=${'b'.repeat(3000)}`;
    expect(jsonLdHasOnlyOtherProducts(listing('/p/lamp?variant=2'), [`https://shop.example/p/lamp${query}`])).toBe(false);
    expect(jsonLdHasOnlyOtherProducts(listing(`/p/lamp${query}`), ['https://shop.example/p/lamp'])).toBe(false);
    expect(jsonLdHasOnlyOtherProducts(listing('?variant=2'), ['https://shop.example/p/lamp?variant=1'])).toBe(false);
    expect(jsonLdHasOnlyOtherProducts(listing('/p/mug'), ['https://shop.example/p/lamp'])).toBe(true);
  });

  it('a very long address names no page', () => {
    expect(jsonLdHasOnlyOtherProducts(listing(long(500)), [long(500)])).toBe(false);
    expect(jsonLdHasOnlyOtherProducts(listing(long(1000)), [long(1000)])).toBe(true);
    expect(jsonLdHasOnlyOtherProducts(listing('?a'), [long(1000)])).toBe(true);
    // The requested address still counts when only the final one is too long.
    expect(jsonLdHasOnlyOtherProducts(listing('/p/lamp'), [long(1000), 'https://shop.example/p/lamp'])).toBe(false);
  });
});
