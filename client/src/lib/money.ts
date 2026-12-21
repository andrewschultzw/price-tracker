/**
 * Prices in their store's currency. Prices are stored as plain numbers; the
 * currency comes from the store, which is the domain of a link or of a
 * product key ("amazon.co.uk/dp/B0..."). Any store not listed here is a US
 * store and shows "$", as before.
 *
 * The one table of store currencies. Every regional store the server keys
 * apart (REGIONAL_STORES, server/src/lib/normalize-url.ts) must be here; a
 * server test checks it. Amazon stores the server never folds into
 * amazon.com (amazon.in, amazon.nl, ...) are here too.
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

const formatters = new Map<string, Intl.NumberFormat>();
function formatter(currency: string, short: boolean): Intl.NumberFormat {
  const key = `${currency}|${short}`;
  let f = formatters.get(key);
  if (!f) {
    // en-US, no grouping: a US price reads exactly as before ("$1234.50").
    // Short (chart axes, targets) drops zero decimals, like the old "$20".
    f = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      useGrouping: false,
      ...(short ? { minimumFractionDigits: 0 } : {}),
    });
    formatters.set(key, f);
  }
  return f;
}

/** A price in its currency: "$12.34", "£12.34", "€12.34", "CA$12.34", "¥1234". */
export function formatMoney(value: number, currency: string = 'USD'): string {
  return formatter(currency, false).format(value);
}

/** As formatMoney, without trailing zero decimals: "$20", "£19.5". */
export function formatMoneyShort(value: number, currency: string = 'USD'): string {
  return formatter(currency, true).format(value);
}
