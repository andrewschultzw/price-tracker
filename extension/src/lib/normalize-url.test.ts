// Parity test: outputs must match server/src/lib/normalize-url.test.ts
// for the same inputs. This is a drift detector.
import { describe, it, expect } from 'vitest';
import { normalizeTrackerUrl } from './normalize-url.js';

describe('normalizeTrackerUrl — parity with server', () => {
  it('canonicalizes amazon variants to amazon.com', () => {
    expect(normalizeTrackerUrl('https://www.amazon.com/dp/B01N5IB20Q'))
      .toBe('amazon.com/dp/b01n5ib20q');
    expect(normalizeTrackerUrl('https://smile.amazon.com/dp/B01N5IB20Q'))
      .toBe('amazon.com/dp/b01n5ib20q');
    expect(normalizeTrackerUrl('https://amazon.co.uk/dp/B01N5IB20Q'))
      .toBe('amazon.com/dp/b01n5ib20q');
  });

  it('strips tracking + utm params, keeps product params', () => {
    expect(normalizeTrackerUrl(
      'https://www.amazon.com/dp/B01?tag=foo&ref=bar&utm_source=z&size=large',
    )).toBe('amazon.com/dp/b01?size=large');
  });

  it('returns null on malformed input', () => {
    expect(normalizeTrackerUrl('not a url')).toBeNull();
    expect(normalizeTrackerUrl('')).toBeNull();
  });

  it('keys every Amazon link form of one product on the ASIN', () => {
    const forms = [
      'https://www.amazon.com/dp/B0FAKE1234',
      'https://www.amazon.com/gp/product/B0FAKE1234?psc=1',
      'https://www.amazon.com/Fake-Widget-3000/dp/B0FAKE1234/ref=sr_1_1?qid=1&sr=8-1',
      'https://smile.amazon.com/gp/aw/d/B0FAKE1234',
      'https://www.amazon.co.uk/dp/B0FAKE1234',
    ];
    for (const f of forms) expect(normalizeTrackerUrl(f)).toBe('amazon.com/dp/b0fake1234');
  });

  it('strips list ids and affiliate link ids from ASIN-less Amazon links', () => {
    expect(normalizeTrackerUrl('https://www.amazon.com/hz/wishlist/ls?colid=FAKELIST&coliid=IFAKE&linkId=abc&tag=x-20'))
      .toBe('amazon.com/hz/wishlist/ls');
  });

  it('does not strip Amazon-only search params from other retailers', () => {
    expect(normalizeTrackerUrl('https://shop.example.com/item?th=2&sr=big')).toBe('shop.example.com/item?sr=big&th=2');
  });

  it('does not strip Amazon share params from other retailers', () => {
    expect(normalizeTrackerUrl('https://shop.example.com/p?Ref=abc&id=5&colid=red&creative=x&linkId=1'))
      .toBe('shop.example.com/p?colid=red&creative=x&id=5&linkId=1&Ref=abc');
    expect(normalizeTrackerUrl('https://shop.example.com/p?TAG=x&tag=y')).toBe('shop.example.com/p?TAG=x');
  });

  it('strips Amazon params on regional stores outside the alias table', () => {
    expect(normalizeTrackerUrl('https://www.amazon.in/hz/wishlist/ls?colid=FAKELIST&linkId=abc&qid=5'))
      .toBe('amazon.in/hz/wishlist/ls');
    expect(normalizeTrackerUrl('https://www.amazon.in/dp/B0FAKE1234?th=1&qid=5')).toBe('amazon.in/dp/b0fake1234');
  });

  it('strips trailing slash on path', () => {
    expect(normalizeTrackerUrl('https://newegg.com/p/A/'))
      .toBe('newegg.com/p/a');
  });
});
