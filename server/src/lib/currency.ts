/**
 * Prices in their store's currency, on the server: the currency each new
 * price_history row stores, and the amounts in alert, digest and AI text
 * (formatMoney; the basket alerts are still in dollars). Prices are stored as plain
 * numbers; the currency comes from the store, which is the domain of a link
 * or of a product key ("amazon.co.uk/dp/B0..."). Any store not listed here
 * is a US store, in dollars.
 *
 * The client has the same table (client/src/lib/money.ts STORE_CURRENCIES);
 * store-currencies.test.ts checks the two match and that every regional
 * store (REGIONAL_STORES, normalize-url.ts) is in them.
 */
export const STORE_CURRENCIES: Record<string, string> = {
  'amazon.ca': 'CAD',
  'amazon.co.uk': 'GBP',
  'amazon.de': 'EUR',
  'amazon.fr': 'EUR',
  'amazon.it': 'EUR',
  'amazon.es': 'EUR',
  'amazon.nl': 'EUR',
  'amazon.com.be': 'EUR',
  'amazon.ie': 'EUR',
  'amazon.co.jp': 'JPY',
  'amazon.com.mx': 'MXN',
  'amazon.com.au': 'AUD',
  'amazon.in': 'INR',
  'amazon.com.br': 'BRL',
  'amazon.se': 'SEK',
  'amazon.pl': 'PLN',
  'amazon.sg': 'SGD',
  'amazon.ae': 'AED',
  'amazon.sa': 'SAR',
  'amazon.com.tr': 'TRY',
  'ebay.co.uk': 'GBP',
  'ebay.ca': 'CAD',
  'ebay.de': 'EUR',
  'newegg.ca': 'CAD',
  'bestbuy.ca': 'CAD',
  'walmart.ca': 'CAD',
  'costco.ca': 'CAD',
  'homedepot.ca': 'CAD',
  'lowes.ca': 'CAD',
};

/** The host of a link or a product key, lowercased, or null. */
function hostOf(urlOrKey: string): string | null {
  const text = urlOrKey.trim();
  if (!text) return null;
  try {
    // A product key has no scheme.
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
      .hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
}

/** The ISO currency of the store a link or product key is on: 'USD' unless listed. */
export function currencyFor(urlOrKey: string | null | undefined): string {
  const host = urlOrKey ? hostOf(urlOrKey) : null;
  if (!host) return 'USD';
  for (const [store, currency] of Object.entries(STORE_CURRENCIES)) {
    if (host === store || host.endsWith(`.${store}`)) return currency;
  }
  return 'USD';
}

/**
 * The smallest drop worth telling someone about, by currency: about a
 * quarter of a dollar, in a step that is round there. Two decimals or none,
 * as the currency has.
 */
const SMALLEST_DROPS: Record<string, number> = {
  JPY: 25, MXN: 5, INR: 20, BRL: 1, SEK: 2, PLN: 1, AED: 1, SAR: 1, TRY: 10,
};

/** 0.25 (dollars, euros, pounds) unless listed. */
export const smallestDrop = (currency: string): number => SMALLEST_DROPS[currency] ?? 0.25;

const formatters = new Map<string, Intl.NumberFormat>();

/**
 * A price in its currency: "$12.34", "£12.34", "€12.34", "CA$12.34", "¥1234".
 * en-US with no grouping. Dollars keep the old `$${price.toFixed(2)}`
 * rounding, so US alert text is unchanged: toFixed rounds the binary value
 * (1.005 reads "$1.00"), where Intl would round the decimal one up ("$1.01").
 * A negative amount reads "-$5.00", as every currency (and the client) does.
 * A value that isn't finite reads "—".
 */
export function formatMoney(value: number, currency: string = 'USD'): string {
  if (!Number.isFinite(value)) return '—';
  if (currency === 'USD') return `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
  let f = formatters.get(currency);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { style: 'currency', currency, useGrouping: false });
    formatters.set(currency, f);
  }
  return f.format(value);
}
