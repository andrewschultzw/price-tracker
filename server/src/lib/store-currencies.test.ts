import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REGIONAL_STORES } from './normalize-url.js';

// The client shows each store's prices in its currency, from one table
// (client/src/lib/money.ts). A regional store added here without a currency
// there would show its pounds or euros as dollars.
function clientStoreCurrencies(): Record<string, string> {
  const text = readFileSync(resolve(import.meta.dirname, '../../../client/src/lib/money.ts'), 'utf8');
  const block = /export const STORE_CURRENCIES: Record<string, string> = \{([\s\S]*?)\n\};/.exec(text);
  if (!block) throw new Error('STORE_CURRENCIES not found in client/src/lib/money.ts');
  const entries = [...block[1].matchAll(/'([a-z0-9.-]+)':\s*'([A-Z]{3})'/g)].map(m => [m[1], m[2]] as const);
  return Object.fromEntries(entries);
}

describe("every regional store has a currency in the client's table", () => {
  const table = clientStoreCurrencies();

  it('the table is read (not empty)', () => {
    expect(Object.keys(table).length).toBeGreaterThan(REGIONAL_STORES.length - 1);
  });

  it.each(REGIONAL_STORES.map(s => [s]))('%s', store => {
    expect(table[store], `${store} has no currency in STORE_CURRENCIES`).toMatch(/^[A-Z]{3}$/);
    // A regional store is its own store: never priced as the US one.
    expect(table[store]).not.toBe('USD');
  });
});
