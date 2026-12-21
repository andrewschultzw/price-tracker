import { describe, it, expect, vi } from 'vitest';

vi.mock('../config.js', () => ({
  config: {
    smtpHost: 'smtp.example.com',
    smtpPort: 465,
    smtpUser: 'sender@example.com',
    smtpPass: 'app-pass',
    smtpFrom: 'Price Tracker <alerts@example.com>',
  },
  isEmailConfigured: () => true,
}));
vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { buildCombinedPriceAlertEmail, buildPriceAlertEmail, type CombinedAlertItem } from './email.js';

function item(overrides: Partial<CombinedAlertItem> = {}): CombinedAlertItem {
  return {
    trackerId: 1,
    productName: 'Acme Widget Clamp 2-Pack',
    url: 'https://shop-one.example/item/1',
    price: 63.99,
    oldPrice: 79.99,
    thresholdPrice: 70,
    confidence: { level: 'MEDIUM', reasons: ['Below 90-day average'] },
    aiCommentary: null,
    condition: null,
    low: null,
    ...overrides,
  };
}

const HELD_WHY = "this price was read from the whole page and is far from the store's usual listed price, so the page may no longer show this product.";

describe('a held read in an email', () => {
  const tracker = { name: 'Acme Widget Clamp 2-Pack', url: 'https://shop-one.example/item/1', threshold_price: 70 };
  const strong = { level: 'HIGH' as const, reasons: ['Lowest in 90 days'] };

  it('one alert: "Check first" subject with no deal badge, and a first row saying why', () => {
    const msg = buildPriceAlertEmail(tracker, 12, null, strong, null, null, 'USD', true)!;
    expect(msg.subject).toBe('Check first: Acme Widget Clamp 2-Pack is $12.00');
    expect(msg.text.split('\n')[0]).toBe(`Check first: ${HELD_WHY}`);
    expect(msg.html).toContain(HELD_WHY.replace(/'/g, '&#39;'));
    expect(msg.html.indexOf('Check first')).toBeLessThan(msg.html.indexOf('Target'));
    // The rest is the ordinary alert.
    expect(msg.text).toContain('Acme Widget Clamp 2-Pack dropped to $12.00');
  });

  it('one alert that was not held is unchanged', () => {
    const msg = buildPriceAlertEmail(tracker, 12, null, strong, null, null, 'USD', false)!;
    expect(msg.subject).toBe('[Strong Buy] Price drop: Acme Widget Clamp 2-Pack is $12.00');
    expect(msg.text).not.toContain('Check first');
    expect(msg.html).not.toContain('Check first');
  });

  it('several alerts: the held one is tagged "check the page" and its score never sets the subject badge', () => {
    const msg = buildCombinedPriceAlertEmail([
      item({ trackerId: 1, price: 12, confidence: strong, held: true }),
      item({ trackerId: 2, productName: 'Other Gadget', url: 'https://shop-two.example/g', confidence: null }),
    ]);
    expect(msg.subject).toBe('2 price alerts: Acme Widget Clamp 2-Pack $12.00, Other Gadget $63.99');
    expect(msg.text).toContain('Acme Widget Clamp 2-Pack @ shop-one.example: $12.00 (was $79.99) [check the page]');
    expect(msg.text).not.toContain('Strong Buy');
    expect(msg.html).toContain('check the page');
    expect(msg.html).not.toContain('Strong Buy');
  });

  it('several alerts: a held item next to a strong one leaves the strong badge on the subject', () => {
    const msg = buildCombinedPriceAlertEmail([
      item({ trackerId: 1, price: 12, confidence: { level: 'MEDIUM', reasons: [] }, held: true }),
      item({ trackerId: 2, productName: 'Other Gadget', url: 'https://shop-two.example/g', confidence: strong }),
    ]);
    expect(msg.subject.startsWith('[Strong Buy] 2 price alerts')).toBe(true);
  });
});

describe('buildCombinedPriceAlertEmail', () => {
  it('same product on two sites: one subject naming the product, site count and lowest price', () => {
    const msg = buildCombinedPriceAlertEmail([
      item({ url: 'https://www.shop-two.example/p/9', price: 64.5, oldPrice: 80 }),
      item(),
    ]);
    expect(msg.subject).toBe('[Good Deal] Price drop: Acme Widget Clamp 2-Pack at 2 sites, from $63.99');
    // Both sites, both prices and both old prices in each body.
    for (const body of [msg.text, msg.html]) {
      expect(body).toContain('shop-one.example');
      expect(body).toContain('shop-two.example');
      expect(body).toContain('$63.99');
      expect(body).toContain('$64.50');
      expect(body).toContain('$79.99');
      expect(body).toContain('$80.00');
      expect(body).toContain('Good Deal');
    }
    // Lowest price is listed first.
    expect(msg.text.indexOf('$63.99')).toBeLessThan(msg.text.indexOf('$64.50'));
    expect(msg.html).toContain('href="https://shop-one.example/item/1"');
    expect(msg.html).toContain('href="https://www.shop-two.example/p/9"');
  });

  it('uses the strongest label in the batch', () => {
    const msg = buildCombinedPriceAlertEmail([
      item(),
      item({ url: 'https://shop-two.example/x', confidence: { level: 'HIGH', reasons: [] } }),
    ]);
    expect(msg.subject.startsWith('[Strong Buy] ')).toBe(true);
  });

  it('no label when every alert is LOW or has no confidence', () => {
    const msg = buildCombinedPriceAlertEmail([
      item({ confidence: null }),
      item({ url: 'https://shop-two.example/x', confidence: { level: 'LOW', reasons: [] } }),
    ]);
    expect(msg.subject).toBe('Price drop: Acme Widget Clamp 2-Pack at 2 sites, from $63.99');
  });

  it('mixed products: count plus the first two names, then "+N more"', () => {
    const msg = buildCombinedPriceAlertEmail([
      item(),
      item({ trackerId: 2, productName: 'Gizmo Router', url: 'https://shop-two.example/r', price: 120, oldPrice: 150 }),
      item({ trackerId: 3, productName: 'Thing Three', url: 'https://shop-three.example/t', price: 5, oldPrice: 6 }),
    ]);
    expect(msg.subject).toBe(
      '[Good Deal] 3 price alerts: Acme Widget Clamp 2-Pack $63.99, Gizmo Router $120.00, +1 more',
    );
    expect(msg.text).toContain('Thing Three');
  });

  it('"+N more" counts products, not extra sites of a named product', () => {
    const msg = buildCombinedPriceAlertEmail([
      item(),
      item({ url: 'https://shop-two.example/x', price: 64 }),
      item({ trackerId: 2, productName: 'Gizmo Router', url: 'https://shop-two.example/r', price: 120 }),
    ]);
    expect(msg.subject).toBe('[Good Deal] 3 price alerts: Acme Widget Clamp 2-Pack $63.99, Gizmo Router $120.00');
  });

  it('truncates long product names in a mixed subject', () => {
    const long = 'A'.repeat(80);
    const msg = buildCombinedPriceAlertEmail([
      item({ productName: long }),
      item({ trackerId: 2, productName: 'Short', url: 'https://shop-two.example/r' }),
    ]);
    expect(msg.subject).not.toContain(long);
    expect(msg.subject).toContain('…');
  });

  it('back-in-stock on every site keeps that wording', () => {
    const low = { tier: 'back_in_stock', context: 'Back in stock at $63.99' };
    const msg = buildCombinedPriceAlertEmail([
      item({ thresholdPrice: null, low, oldPrice: null }),
      item({ thresholdPrice: null, low, oldPrice: null, url: 'https://shop-two.example/x', price: 70 }),
    ]);
    expect(msg.subject).toBe('[Good Deal] Back in stock: Acme Widget Clamp 2-Pack at 2 sites, from $63.99');
    expect(msg.text).toContain('Back in stock at $63.99');
  });

  it('mixed kinds on one product fall back to "Price alerts"', () => {
    const msg = buildCombinedPriceAlertEmail([
      item(),
      item({ url: 'https://shop-two.example/x', thresholdPrice: null, low: { tier: 'low_all_time', context: 'Lowest ever' } }),
    ]);
    expect(msg.subject).toBe('[Good Deal] Price alerts: Acme Widget Clamp 2-Pack at 2 sites, from $63.99');
  });

  it('omits the old price when it is missing or not higher', () => {
    const msg = buildCombinedPriceAlertEmail([
      item({ oldPrice: null }),
      item({ url: 'https://shop-two.example/x', price: 64, oldPrice: 64 }),
    ]);
    expect(msg.text).not.toContain('was ');
  });

  it('tags non-new condition and escapes HTML in names', () => {
    const msg = buildCombinedPriceAlertEmail([
      item({ productName: '<b>Bad</b> & Co', condition: 'warehouse' }),
      item({ productName: '<b>Bad</b> & Co', url: 'https://shop-two.example/x' }),
    ]);
    expect(msg.html).not.toContain('<b>Bad</b>');
    expect(msg.html).toContain('&lt;b&gt;Bad&lt;/b&gt; &amp; Co');
    expect(msg.text).toContain('$63.99 (Warehouse)');
  });
});
