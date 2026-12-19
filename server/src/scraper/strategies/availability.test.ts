import { describe, expect, it } from 'vitest';
import { extractAvailability } from './availability.js';

const ld = (obj: unknown): string =>
  `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

describe('extractAvailability', () => {
  it('maps schema.org InStock in all URL spellings', () => {
    for (const v of ['https://schema.org/InStock', 'http://schema.org/InStock', 'InStock', 'instock']) {
      expect(extractAvailability(ld({ '@type': 'Offer', availability: v }))).toBe('in_stock');
    }
  });

  it('maps OutOfStock / SoldOut / Discontinued', () => {
    for (const v of ['https://schema.org/OutOfStock', 'SoldOut', 'Discontinued']) {
      expect(extractAvailability(ld({ '@type': 'Offer', availability: v }))).toBe('out_of_stock');
    }
  });

  it('finds signals nested in Product.offers and @graph', () => {
    const html = ld({
      '@graph': [{ '@type': 'Product', offers: { '@type': 'Offer', availability: 'https://schema.org/OutOfStock' } }],
    });
    expect(extractAvailability(html)).toBe('out_of_stock');
  });

  it('any in-stock variant wins over sold-out variants', () => {
    const html = ld({
      '@type': 'Product',
      offers: [
        { availability: 'https://schema.org/OutOfStock' },
        { availability: 'https://schema.org/InStock' },
      ],
    });
    expect(extractAvailability(html)).toBe('in_stock');
  });

  it('no signal and unknown values return null (never inferred)', () => {
    expect(extractAvailability('<html><body>plain page</body></html>')).toBeNull();
    expect(extractAvailability(ld({ availability: 'https://schema.org/BackOrder' }))).toBeNull();
    expect(extractAvailability(ld({ availability: 42 }))).toBeNull();
  });

  it('tolerates invalid JSON-LD blocks', () => {
    const html = `<script type="application/ld+json">{broken</script>` +
      ld({ availability: 'InStock' });
    expect(extractAvailability(html)).toBe('in_stock');
  });

  describe("other products on the page don't decide this product's stock", () => {
    const other = (availability: string) =>
      ({ '@type': 'Product', name: 'Made-up Accessory', offers: { '@type': 'Offer', price: '9.99', availability } });

    it("a sold-out product isn't in stock because a recommendation is", () => {
      const html = ld({
        '@graph': [
          { '@type': 'Product', name: 'Made-up Widget', offers: { '@type': 'Offer', availability: 'OutOfStock' } },
          { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: other('InStock') }] },
        ],
      });
      expect(extractAvailability(html)).toBe('out_of_stock');
    });

    it.each(['itemListElement', 'isRelatedTo', 'isSimilarTo', 'isAccessoryOrSparePartFor', 'isConsumableFor'])(
      'sold-out products under %s give no signal for a page with none of its own',
      (key) => {
        expect(extractAvailability(ld({ '@type': 'Product', name: 'Made-up Widget', [key]: [other('SoldOut')] }))).toBeNull();
      },
    );

    it("a product listed under those keys that names this page is the page's own", () => {
      const self = {
        '@type': 'Product', '@id': 'https://shop.example/p/made-up-widget', name: 'Made-up Widget',
        offers: { '@type': 'Offer', price: '59', availability: 'OutOfStock' },
      };
      const html = ld({ '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: self }] });
      expect(extractAvailability(html, ['https://shop.example/p/made-up-widget'])).toBe('out_of_stock');
      // Without the page's URL (or on another page), it's another product.
      expect(extractAvailability(html)).toBeNull();
      expect(extractAvailability(html, ['https://shop.example/p/another-made-up-thing'])).toBeNull();
    });

    it("a recommendation with a fragment-only id doesn't make a sold-out product in stock", () => {
      const html = ld({
        '@graph': [
          { '@type': 'Product', name: 'Made-up Widget', offers: { '@type': 'Offer', price: '59', availability: 'OutOfStock' } },
          { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: { ...other('InStock'), '@id': '#rec-1' } }] },
        ],
      });
      expect(extractAvailability(html, ['https://shop.example/p/made-up-widget'])).toBe('out_of_stock');
    });

    it('also when the list entry names the page, or the URL is relative', () => {
      const item = { '@type': 'Product', name: 'Made-up Widget', offers: { '@type': 'Offer', availability: 'OutOfStock' } };
      const onEntry = ld({ '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', '@id': '/p/made-up-widget', item }] });
      expect(extractAvailability(onEntry, ['https://shop.example/p/made-up-widget'])).toBe('out_of_stock');
      expect(extractAvailability(onEntry, ['https://shop.example/p/another-made-up-thing'])).toBeNull();
    });

    it("an in-stock offer isn't sold out because its add-on is", () => {
      const html = ld({
        '@type': 'Product', name: 'Made-up Widget',
        offers: { '@type': 'Offer', price: '20', availability: 'InStock', addOn: { '@type': 'Offer', availability: 'OutOfStock' } },
      });
      expect(extractAvailability(html)).toBe('in_stock');
      const soldOutAddOnOnly = ld({
        '@type': 'Product', name: 'Made-up Widget',
        offers: { '@type': 'Offer', price: '20', addOn: { '@type': 'Offer', availability: 'OutOfStock' } },
      });
      expect(extractAvailability(soldOutAddOnOnly)).toBeNull();
    });
  });
});
