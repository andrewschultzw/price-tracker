import { describe, it, expect } from 'vitest';
import { currencyFor, currencySymbol, formatMoney, formatMoneyShort, formatTotals, totalsByCurrency, STORE_CURRENCIES } from './money';

describe('currencyFor', () => {
  it.each([
    ['https://www.amazon.co.uk/dp/B0MADEUP01', 'GBP'],
    ['amazon.co.uk/dp/B0MADEUP01', 'GBP'],
    ['https://smile.amazon.de/dp/B0MADEUP01', 'EUR'],
    ['https://www.amazon.ca/dp/B0MADEUP01', 'CAD'],
    ['https://www.amazon.co.jp/dp/B0MADEUP01', 'JPY'],
    ['https://www.amazon.com.mx/dp/B0MADEUP01', 'MXN'],
    ['amazon.com.au/dp/B0MADEUP01', 'AUD'],
    ['https://www.bestbuy.ca/en-ca/product/made-up/123', 'CAD'],
    ['HTTPS://WWW.EBAY.CO.UK/itm/123', 'GBP'],
    ['https://www.amazon.in/dp/B0MADEUP01', 'INR'],
  ])('%s is in %s', (url, currency) => {
    expect(currencyFor(url)).toBe(currency);
  });

  it.each([
    'https://www.amazon.com/dp/B0MADEUP01',
    'amazon.com/dp/B0MADEUP01',
    'https://shop.example/products/widget',
    // Lookalikes are not the store.
    'https://notamazon.co.uk.example/dp/B0MADEUP01',
    'https://myamazon.ca/dp/B0MADEUP01',
    '',
    '   ',
    'not a url at all',
  ])('%j is a US store: USD', url => {
    expect(currencyFor(url)).toBe('USD');
  });

  it('nothing to go on is USD', () => {
    expect(currencyFor(null)).toBe('USD');
    expect(currencyFor(undefined)).toBe('USD');
  });

  it('every listed currency is one Intl knows', () => {
    for (const currency of new Set(Object.values(STORE_CURRENCIES))) {
      expect(() => formatMoney(1, currency)).not.toThrow();
    }
  });
});

describe('formatMoney', () => {
  it('a US price reads exactly as before', () => {
    for (const v of [0, 0.5, 12.34, 19.99, 1234.5, 100000]) {
      expect(formatMoney(v)).toBe(`$${v.toFixed(2)}`);
      expect(formatMoney(v, 'USD')).toBe(`$${v.toFixed(2)}`);
    }
  });

  it('a negative amount puts the sign first ("-$5.00", was "$-5.00")', () => {
    expect(formatMoney(-5)).toBe('-$5.00');
    expect(formatMoney(-5, 'GBP')).toBe('-£5.00');
  });

  it.each([
    ['GBP', 12.34, '£12.34'],
    ['EUR', 1234.5, '€1234.50'],
    ['CAD', 49.99, 'CA$49.99'],
    ['JPY', 1234, '¥1234'],
    ['AUD', 5, 'A$5.00'],
  ])('%s %d is %s', (currency, value, shown) => {
    expect(formatMoney(value, currency)).toBe(shown);
  });

  it('short form drops zero decimals, as the chart axis did', () => {
    expect(formatMoneyShort(20)).toBe('$20');
    expect(formatMoneyShort(19.5)).toBe('$19.5');
    expect(formatMoneyShort(19.99)).toBe('$19.99');
    expect(formatMoneyShort(20, 'GBP')).toBe('£20');
  });

  it('a value that is not finite reads "—", not "$∞" or "$NaN"', () => {
    expect(formatMoney(Infinity)).toBe('—');
    expect(formatMoney(-Infinity, 'GBP')).toBe('—');
    expect(formatMoney(NaN)).toBe('—');
    expect(formatMoneyShort(Infinity)).toBe('—');
  });
});

describe('currencySymbol', () => {
  it.each([['USD', '$'], ['GBP', '£'], ['EUR', '€'], ['CAD', 'CA$'], ['JPY', '¥']])('%s is %s', (c, sign) => {
    expect(currencySymbol(c)).toBe(sign);
  });
});

describe('totals by currency', () => {
  const items = [
    { v: 10, c: 'GBP' },
    { v: 5, c: 'USD' },
    { v: 2.5, c: 'GBP' },
    { v: 100, c: 'EUR' },
  ];

  it('sums each currency apart', () => {
    const totals = totalsByCurrency(items, i => i.v, i => i.c);
    expect(Object.fromEntries(totals)).toEqual({ GBP: 12.5, USD: 5, EUR: 100 });
  });

  it('shows dollars first, then the largest', () => {
    expect(formatTotals(totalsByCurrency(items, i => i.v, i => i.c))).toBe('$5.00 + €100.00 + £12.50');
  });

  it('one currency is one figure, as before', () => {
    expect(formatTotals(new Map([['USD', 12.3]]))).toBe('$12.30');
  });

  it('none is empty', () => {
    expect(formatTotals(new Map())).toBe('');
  });
});
