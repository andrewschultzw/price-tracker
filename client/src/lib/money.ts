/**
 * Prices in their store's currency. Prices are stored as plain numbers; the
 * currency comes from the store, which is the domain of a link or of a
 * product key ("amazon.co.uk/dp/B0..."). Any store not listed here is a US
 * store and shows "$", as before.
 *
 * The server has the same table (server/src/lib/currency.ts) for its alert
 * text and stored readings; a server test checks the two match and that
 * every regional store it keys apart (REGIONAL_STORES,
 * server/src/lib/normalize-url.ts) is here. Amazon stores the server never folds into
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

/**
 * A seller's currency: the store of the page its price was read on (its
 * key), so a share link counts as the store it led to; else its link.
 */
export function sellerCurrency(seller: { url: string; page_key?: string | null }): string {
  return currencyFor(seller.page_key || seller.url);
}

/** A purchase's currency: the server's, else its seller's or tracker's link. */
export function purchaseCurrency(p: {
  currency?: string;
  seller_label: string | null;
  tracker_url: string;
}): string {
  return p.currency ?? currencyFor(p.seller_label ?? p.tracker_url);
}

/**
 * An alert's currency: the server's (the page its price was read on), else
 * its seller's or tracker's link.
 */
export function alertCurrency(a: { currency?: string; seller_url: string | null; tracker_url: string }): string {
  return a.currency ?? currencyFor(a.seller_url ?? a.tracker_url);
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

/**
 * A price in its currency: "$12.34", "£12.34", "€12.34", "CA$12.34", "¥1234".
 * A value that isn't finite reads "—" (not "$∞" or "$NaN").
 */
export function formatMoney(value: number, currency: string = 'USD'): string {
  if (!Number.isFinite(value)) return '—';
  return formatter(currency, false).format(value);
}

/** A currency's sign as prices show it: "$", "£", "€", "CA$", "¥". */
export function currencySymbol(currency: string = 'USD'): string {
  return formatter(currency, true).formatToParts(0).find(p => p.type === 'currency')?.value ?? currency;
}

/** As formatMoney, without trailing zero decimals: "$20", "£19.5". */
export function formatMoneyShort(value: number, currency: string = 'USD'): string {
  if (!Number.isFinite(value)) return '—';
  return formatter(currency, true).format(value);
}

/**
 * Amounts summed apart by currency: pounds and dollars can't be added, so a
 * total over trackers in several stores is one figure per currency.
 */
export type MoneyTotals = ReadonlyMap<string, number>;

/** Sums `items` by currency, in first-seen order. */
export function totalsByCurrency<T>(
  items: Iterable<T>,
  amount: (item: T) => number,
  currency: (item: T) => string,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const item of items) {
    const c = currency(item);
    totals.set(c, (totals.get(c) ?? 0) + amount(item));
  }
  return totals;
}

/**
 * Totals in their currencies, dollars first, then the largest:
 * "$40.00 + £12.00". Empty when there are none.
 */
export function formatTotals(totals: MoneyTotals, opts: { grouped?: boolean } = {}): string {
  return [...totals.entries()]
    .sort(([a, x], [b, y]) => (a === 'USD' ? -1 : b === 'USD' ? 1 : y - x))
    .map(([currency, value]) => (opts.grouped ? formatMoneyGrouped(value, currency) : formatMoney(value, currency)))
    .join(' + ');
}

const groupedFormatters = new Map<string, Intl.NumberFormat>();

/** As formatMoney, with thousands separators, for a headline figure: "$1,247.83", "£1,200.00". */
export function formatMoneyGrouped(value: number, currency: string = 'USD'): string {
  if (!Number.isFinite(value)) return '—';
  let f = groupedFormatters.get(currency);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { style: 'currency', currency });
    groupedFormatters.set(currency, f);
  }
  return f.format(value);
}

/**
 * The public savings rollup's figures by currency, above zero only. An
 * older server sends only total_saved (dollars).
 */
export function savingsTotals(s: { total_saved: number; totals?: Array<{ currency: string; saved: number }> }): MoneyTotals {
  const list = s.totals ?? [{ currency: 'USD', saved: s.total_saved }];
  return new Map(list.filter(t => t.saved > 0).map(t => [t.currency, t.saved]));
}
