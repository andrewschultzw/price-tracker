import { describe, it, expect } from 'vitest';
import { extractFromJsonLd } from './jsonld.js';
import { extractAvailability } from './availability.js';
import { matchingVariants, variantCondition, withMatchingOffers } from './offer-condition.js';
import type { TrackerUrlCondition } from '../../db/queries.js';

// Made-up products only: this repo is public.
const S = 'https://schema.org/';
type Extra = Record<string, unknown>;
const offer = (price: number | null, condition?: unknown, stock?: string, extra: Extra = {}) => ({
  '@type': 'Offer',
  ...(price === null ? {} : { price }),
  ...(condition === undefined ? {} : { itemCondition: condition }),
  ...(stock ? { availability: S + stock } : {}),
  ...extra,
});
const NEW = `${S}NewCondition`, REFURB = `${S}RefurbishedCondition`, USED = `${S}UsedCondition`, DAMAGED = `${S}DamagedCondition`;
const product = (offers: unknown, extra: Extra = {}) => ({ '@type': 'Product', name: 'Widget', offers, ...extra });
const page = (...blocks: unknown[]) => blocks.map(b => `<script type="application/ld+json">${JSON.stringify(b)}</script>`).join('');
const read = (offers: unknown, label: TrackerUrlCondition, extra: Extra = {}) => {
  const html = page(product(offers, extra));
  return extractAvailability(html, [], label) === 'out_of_stock' ? 'out of stock' : extractFromJsonLd(html, label);
};

describe('which offer a label takes', () => {
  const all = [offer(150, DAMAGED), offer(190, USED), offer(216, REFURB), offer(249, NEW)];

  it.each<[TrackerUrlCondition, number]>([
    ['new', 249], ['refurb', 216], ['warehouse', 190], ['open_box', 190],
  ])('%s reads its own offer, whatever is listed first', (label, price) => {
    expect(read(all, label)).toBe(price);
    expect(read([...all].reverse(), label)).toBe(price);
  });

  it('an offer that states no condition is new', () => {
    expect(read([offer(190, USED), offer(249)], 'new')).toBe(249);
    expect(read([offer(249), offer(216, REFURB)], 'refurb')).toBe(216);
  });

  it.each([
    'https://schema.org/RefurbishedCondition', 'http://schema.org/RefurbishedCondition',
    'https://www.schema.org/RefurbishedCondition', 'schema:RefurbishedCondition',
    'RefurbishedCondition', 'refurbished', 'Refurbished', { '@id': REFURB }, [REFURB],
  ])('reads the condition written as %j', written => {
    expect(read([offer(216, written), offer(249, NEW)], 'new')).toBe(249);
  });

  it('"open box" in words is for an open-box store only', () => {
    const offers = [offer(230, 'Open Box'), offer(190, USED), offer(249)];
    expect(read(offers, 'open_box')).toBe(230);
    expect(read(offers, 'warehouse')).toBe(190);
    expect(read(offers, 'new')).toBe(249);
  });

  it('offers that state nothing take the condition of their product', () => {
    expect(read([offer(216), offer(249, NEW)], 'new', { itemCondition: REFURB })).toBe(249);
    expect(read([offer(249, NEW), offer(216)], 'refurb', { itemCondition: REFURB })).toBe(216);
  });

  it('several offers of the same condition: the first listed, as before', () => {
    expect(read([offer(216, REFURB), offer(259, NEW), offer(249, NEW)], 'new')).toBe(259);
  });
});

describe('a price range (AggregateOffer)', () => {
  const range = (offers: unknown, extra: Extra = {}) => ({ '@type': 'AggregateOffer', lowPrice: 190, highPrice: 259, offers, ...extra });

  it('with several conditions inside: the lowest offer that matches, not the lowest of all', () => {
    const r = range([offer(259, NEW), offer(190, USED), offer(249, NEW)]);
    expect(read(r, 'new')).toBe(249);
    expect(read(r, 'warehouse')).toBe(190);
  });

  it('with one condition inside, or no offers listed: its low price, as before', () => {
    expect(read(range([offer(259, NEW), offer(249)]), 'new')).toBe(190);
    expect(read(range(undefined), 'new')).toBe(190);
    expect(read(range([offer(259, NEW)]), 'refurb')).toBe(190);
  });

  it('one range per condition: the matching range', () => {
    const list = [range(undefined, { lowPrice: 210, itemCondition: REFURB }), range(undefined, { lowPrice: 245, itemCondition: NEW })];
    expect(read(list, 'new')).toBe(245);
    expect(read(list, 'refurb')).toBe(210);
  });

  it('ranges whose offers carry the condition', () => {
    const list = [range([offer(210, REFURB)], { lowPrice: 210 }), range([offer(245, NEW)], { lowPrice: 245 })];
    expect(read(list, 'new')).toBe(245);
  });

  it("a product's own condition reaches the offers inside its range", () => {
    expect(read(range([offer(200), offer(216, REFURB)], { lowPrice: 200 }), 'refurb', { itemCondition: REFURB })).toBe(200);
  });
});

describe('offers the page marks up oddly', () => {
  const cable = product(offer(12), { name: 'Cable' });
  it.each<[string, Extra]>([
    ['no type', { '@type': undefined }], ['a list', { '@type': ['Offer'] }],
    ['a URL', { '@type': 'http://schema.org/Offer' }], ['another type', { '@type': 'Demand' }],
  ])('the matching offer is read when its type is written as %s, never another product', (_n, type) => {
    const html = page(product([offer(216, REFURB), offer(249, NEW, 'InStock', type)]), cable);
    expect(extractFromJsonLd(html, 'new')).toBe(249);
  });

  it('a price range whose offers have no type', () => {
    const range = { '@type': 'AggregateOffer', lowPrice: 216, offers: [{ price: 249, itemCondition: NEW }, { price: 216, itemCondition: REFURB }] };
    expect(extractFromJsonLd(page(product(range), cable), 'new')).toBe(249);
  });

  it('a price range over one offer that is not in a list', () => {
    const range = { '@type': 'AggregateOffer', lowPrice: 216, offers: offer(216, REFURB) };
    expect(read([range, offer(249, NEW)], 'new')).toBe(249);
  });

  it('a matching offer with no price never sends the reading to another product', () => {
    const html = page(product([offer(216, REFURB), offer(null, NEW, 'SoldOut')]), cable);
    expect(extractFromJsonLd(html, 'new')).toBe(216);
  });

  it('a page nested very deep is read in a moment', () => {
    let offers: unknown = [offer(2, USED), ...Array.from({ length: 5000 }, () => ({ price: 3 }))];
    for (let i = 0; i < 200; i++) offers = [{ offers }];
    const html = page(product(offers));
    const time = (label?: TrackerUrlCondition) => {
      const t = performance.now();
      extractFromJsonLd(html, label);
      return performance.now() - t;
    };
    time('new');
    expect(time('new')).toBeLessThan(500); // a few ms
  });
});

describe('stock', () => {
  it('new sold out, refurbished in stock: out of stock for a new store, $216 for a refurbished one', () => {
    const offers = [offer(249, NEW, 'OutOfStock'), offer(216, REFURB, 'InStock')];
    expect(read(offers, 'new')).toBe('out of stock');
    expect(read(offers, 'refurb')).toBe(216);
  });

  it('a sold-out new offer needs no price to count', () => {
    expect(read([offer(null, NEW, 'SoldOut'), offer(216, REFURB, 'InStock')], 'new')).toBe('out of stock');
  });

  it('matching offers that say nothing about stock: every offer counts, so the page reads as before', () => {
    expect(read([offer(249, NEW), offer(216, REFURB, 'OutOfStock')], 'new')).toBe('out of stock');
  });

  it("another product's stock never stands in for matching offers that say nothing about theirs", () => {
    const main = product([offer(249, NEW), offer(216, REFURB, 'InStock')]);
    const cable = product(offer(12, NEW, 'OutOfStock'), { name: 'Cable' });
    expect(extractAvailability(page(main, cable), [], 'new')).toBe('in_stock');
  });

  it('a range around offers of several conditions: the matching one decides', () => {
    const range = { '@type': 'AggregateOffer', lowPrice: 216, offers: [offer(249, NEW, 'OutOfStock'), offer(216, REFURB, 'InStock')] };
    expect(read(range, 'new')).toBe('out of stock');
    expect(read(range, 'refurb')).toBe(216);
  });

  it('never in stock under a label when the page read out of stock without one', () => {
    const stocks = [undefined, 'InStock', 'OutOfStock'];
    const conditions = [undefined, NEW, REFURB, USED, DAMAGED];
    let checked = 0;
    for (const s1 of stocks) for (const s2 of stocks) for (const c1 of conditions) for (const c2 of conditions) {
      const html = page(product([offer(216, c1, s1), offer(249, c2, s2)]));
      if (extractAvailability(html) !== 'out_of_stock') continue;
      for (const label of ['new', 'refurb', 'warehouse', 'open_box'] as const) {
        expect(extractAvailability(html, [], label)).toBe('out_of_stock');
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});

describe('when nothing matches the label, the page reads as before', () => {
  it.each<[string, unknown, TrackerUrlCondition, number]>([
    ['only refurbished, store labelled new', offer(216, REFURB, 'InStock'), 'new', 216],
    ['refurbished and used, store labelled new', [offer(216, REFURB, 'InStock'), offer(190, USED, 'InStock')], 'new', 216],
    ['only new, store labelled refurbished', [offer(249, NEW, 'InStock')], 'refurb', 249],
    ['the new offer has no price we can read', [offer(216, REFURB), offer(null, NEW)], 'new', 216],
  ])('%s', (_name, offers, label, price) => {
    expect(read(offers, label)).toBe(price);
  });
});

describe('only offers of the same product are weighed against each other', () => {
  it("a new recommendation never stands in for the page's own refurbished item", () => {
    const html = page(product(offer(216, REFURB)), product(offer(12, NEW), { name: 'Cable' }));
    expect(extractFromJsonLd(html, 'new')).toBe(216);
  });

  it('leaves the data it was given alone, and copies a "__proto__" key nowhere', () => {
    const data = JSON.parse('{"@type":"Product","__proto__":{"x":1},"offers":[{"@type":"Offer","price":1,"itemCondition":"used"},{"@type":"Offer","price":2}]}');
    const before = JSON.stringify(data);
    const out = withMatchingOffers(data, 'new', 'price') as Record<string, unknown>;
    expect(JSON.stringify(data)).toBe(before);
    expect(out.x).toBeUndefined();
    expect(out.offers).toHaveLength(1);
  });
});

describe('variant names', () => {
  it.each([
    ['Refurbished', 'refurbished'], ['Black / Certified Refurbished', 'refurbished'], ['Refurbished (Grade A)', 'refurbished'],
    ['Open Box', 'open_box'], ['Open-box / 128 GB', 'open_box'], ['Used - Good', 'used'], ['Pre-Owned', 'used'], ['Used condition', 'used'],
    ['Damaged', 'damaged'],
    ['New', 'new'], ['Default Title', 'new'], ['Used Blue', 'new'], ['Unused', 'new'], ['Box of 12', 'new'],
  ])('%s is %s', (title, condition) => {
    expect(variantCondition(title)).toBe(condition);
  });

  it('a variant with no name is new', () => {
    const v = [{ title: 'Refurbished' }, { title: null }];
    expect(matchingVariants(v, 'new')).toEqual([{ title: null }]);
  });

  it('all of them when none matches the label', () => {
    const v = [{ title: 'Black' }, { title: 'White' }];
    expect(matchingVariants(v, 'refurb')).toBe(v);
  });
});
