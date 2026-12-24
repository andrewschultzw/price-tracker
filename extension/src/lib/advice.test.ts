import { describe, it, expect } from 'vitest';
import { adviceLabel, priceText } from './advice';
import type { PricedTracker } from '../types/api';

describe('priceText', () => {
  it.each([
    [{ last_price: 90 }, '$90.00'],
    [{ last_price: 90, price_condition: 'new', price_gap: null }, '$90.00'],
    [{ last_price: 60, price_condition: 'refurb', price_gap: null }, '$60.00 (Refurbished)'],
    [{ last_price: null }, '—'],
    // 90 is then only the last new price read.
    [{ last_price: 90, price_condition: 'new', price_gap: 'no_new_price' }, 'No new price at the moment'],
    [{ last_price: null, price_condition: null, price_gap: 'no_new_store' }, 'No new store on this item'],
  ] as Array<[Partial<PricedTracker>, string]>)('%o reads "%s"', (tracker, words) => {
    expect(priceText(tracker as PricedTracker)).toBe(words);
  });
});

describe('adviceLabel', () => {
  it.each([
    ['BUY', 'below_usual', 'Good price'],
    ['WAIT', 'above_usual', 'High price'],
    ['HOLD', 'at_usual', 'Usual price'],
    ['HOLD', 'gathering_data', 'Not enough history yet'],
  ] as const)('%s with %s reads "%s"', (tier, key, words) => {
    expect(adviceLabel(tier, key)).toBe(words);
  });
});
