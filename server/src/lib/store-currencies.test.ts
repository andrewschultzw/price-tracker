import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REGIONAL_STORES } from './normalize-url.js';
import { STORE_CURRENCIES, currencyFor, formatMoney } from './currency.js';

// The client shows each store's prices in its currency from its own copy of
// the table (client/src/lib/money.ts); the server uses this one for alert
// text and stored readings. A regional store added without a currency, or
// the two tables drifting apart, would show pounds or euros as dollars.
function clientStoreCurrencies(): Record<string, string> {
  const text = readFileSync(resolve(import.meta.dirname, '../../../client/src/lib/money.ts'), 'utf8');
  const block = /export const STORE_CURRENCIES: Record<string, string> = \{([\s\S]*?)\n\};/.exec(text);
  if (!block) throw new Error('STORE_CURRENCIES not found in client/src/lib/money.ts');
  const entries = [...block[1].matchAll(/'([a-z0-9.-]+)':\s*'([A-Z]{3})'/g)].map(m => [m[1], m[2]] as const);
  return Object.fromEntries(entries);
}

describe('store currencies', () => {
  it("the client's table is the server's, entry for entry", () => {
    const client = clientStoreCurrencies();
    expect(Object.keys(client).length).toBeGreaterThan(REGIONAL_STORES.length - 1);
    expect(client).toEqual(STORE_CURRENCIES);
  });

  it.each(REGIONAL_STORES.map(s => [s]))('regional store %s has a currency of its own', store => {
    expect(STORE_CURRENCIES[store], `${store} has no currency in STORE_CURRENCIES`).toMatch(/^[A-Z]{3}$/);
    // A regional store is its own store: never priced as the US one.
    expect(STORE_CURRENCIES[store]).not.toBe('USD');
  });
});

describe('currencyFor', () => {
  it.each([
    ['https://www.amazon.co.uk/dp/B0MADEUP01', 'GBP'],
    ['amazon.de/dp/b0madeup01', 'EUR'],
    ['https://smile.amazon.ca./dp/B0MADEUP01', 'CAD'],
    ['https://www.amazon.com/dp/B0MADEUP01', 'USD'],
    ['https://shop.example/products/widget', 'USD'],
    // A look-alike domain is not the store.
    ['https://notamazon.co.uk/x', 'USD'],
    ['', 'USD'],
    [null, 'USD'],
    ['not a url at all', 'USD'],
  ])('%s is %s', (input, currency) => {
    expect(currencyFor(input)).toBe(currency);
  });
});

describe('formatMoney', () => {
  it('a dollar price reads exactly as the old `$${price.toFixed(2)}`', () => {
    // 1.005 and 2.675 sit just below the half-cent in binary: toFixed reads
    // them "$1.00" and "$2.67" (Intl would say "$1.01", "$2.68").
    for (const v of [0, 0.5, 12.34, 19.99, 1234.5, 100000, 1.005, 2.675, 8.345]) {
      expect(formatMoney(v)).toBe(`$${v.toFixed(2)}`);
    }
  });

  it('a negative amount puts its sign first, in dollars as in pounds', () => {
    expect(formatMoney(-5)).toBe('-$5.00');
    expect(formatMoney(-1.005)).toBe('-$1.00');
    expect(formatMoney(-5, 'GBP')).toBe('-£5.00');
  });

  it.each([
    ['GBP', 12.34, '£12.34'],
    ['EUR', 1234.5, '€1234.50'],
    ['CAD', 49.99, 'CA$49.99'],
    ['JPY', 1234, '¥1234'],
  ])('%s %d is %s', (currency, value, shown) => {
    expect(formatMoney(value, currency)).toBe(shown);
  });

  it('a value that is not finite reads "—", not "$∞" or "$NaN"', () => {
    expect(formatMoney(Infinity)).toBe('—');
    expect(formatMoney(-Infinity, 'GBP')).toBe('—');
    expect(formatMoney(NaN)).toBe('—');
  });
});
