import { describe, it, expect } from 'vitest';
import { neutralProductLabel, publicProductName, titledSlug, untitledSlug } from './public-name.js';

// All stores, keys and titles are made up (or a store's bare domain).
describe('neutralProductLabel', () => {
  it('names a known store, from a key or a URL, any region or subdomain', () => {
    expect(neutralProductLabel('amazon.com/dp/b0example1')).toBe('Amazon product');
    expect(neutralProductLabel('https://www.amazon.co.uk/dp/B0EXAMPLE1')).toBe('Amazon product');
    expect(neutralProductLabel('bestbuy.com/site/made-up/1.p')).toBe('Best Buy product');
  });

  it('falls back to the domain, or to "Product" without one', () => {
    expect(neutralProductLabel('shop.example/products/made-up-rod')).toBe('shop.example product');
    expect(neutralProductLabel('')).toBe('Product');
  });
});

describe('publicProductName', () => {
  it('is the scraped title when there is one, else the neutral label', () => {
    expect(publicProductName('Made-up Spinning Rod', 'shop.example/p')).toBe('Made-up Spinning Rod');
    expect(publicProductName(null, 'shop.example/p')).toBe('shop.example product');
    expect(publicProductName('   ', 'shop.example/p')).toBe('shop.example product');
  });
});

describe('slugs', () => {
  it('an untitled slug is the key hash only, longer when asked', () => {
    expect(untitledSlug('shop.example/p')).toMatch(/^[0-9a-f]{12}$/);
    expect(untitledSlug('shop.example/p', 4)).toMatch(/^[0-9a-f]{16}$/);
    expect(untitledSlug('shop.example/p', 4).startsWith(untitledSlug('shop.example/p'))).toBe(true);
    expect(untitledSlug('shop.example/q')).not.toBe(untitledSlug('shop.example/p'));
  });

  it('a titled slug is the title words plus the key hash, longer when asked', () => {
    expect(titledSlug('Made-up Spinning Rod, 7 ft', 'shop.example/p')).toMatch(/^made-up-spinning-rod-7-ft-[0-9a-f]{6}$/);
    expect(titledSlug('Made-up Spinning Rod', 'shop.example/p', 4)).toMatch(/^made-up-spinning-rod-[0-9a-f]{10}$/);
  });
});
