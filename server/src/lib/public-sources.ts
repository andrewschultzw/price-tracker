/**
 * The extraction strategies whose prices may count publicly: a product's
 * public page, its history and lowest prices, Deals and the signed-in
 * community low. Only reads of the page's own structured data and the
 * store's own markup. Left out: a user's own CSS selector (it can point at
 * any number on the page) and the AI fallback (a model's reading). Any
 * strategy not listed here, including a future one, stays off public
 * surfaces until it is added. The user's own views show every reading.
 *
 * A row with no source at all predates migration v23 (v38 marked those of
 * CSS-selector trackers, and the rest count, as before), was filled by v38
 * from no row, or was written by an older build after a rollback. So NULL
 * counts as public: every writer must record its strategy (addPriceRecord's
 * `source`, addNotification's `source` or the seller's `last_source`).
 */
export const PUBLIC_PRICE_SOURCES: readonly string[] = [
  'json-ld', 'microdata', 'opengraph', 'css-patterns', 'regex', 'shopify-json',
];

for (const s of PUBLIC_PRICE_SOURCES) {
  // Spliced into SQL as literals below; keep them plain.
  if (!/^[a-z][a-z-]*$/.test(s)) throw new Error('public price source names must be plain lowercase words');
}

/**
 * SQL condition: the given column holds a public source, or none (a row
 * from before sources were recorded). For a column of the row being read,
 * e.g. publicSourceSql('ph.source').
 */
export function publicSourceSql(column: string): string {
  return `(${column} IS NULL OR ${column} IN (${PUBLIC_PRICE_SOURCES.map(s => `'${s}'`).join(', ')}))`;
}
