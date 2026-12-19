/**
 * Availability extraction (back-in-stock, phase 4). Positive signals only:
 * schema.org offer availability inside JSON-LD blocks. No signal → null,
 * and the caller leaves the stored state untouched — a scrape FAILURE must
 * never read as out-of-stock.
 *
 * Multi-offer semantics: a product with any purchasable offer is in stock;
 * out_of_stock requires signals to exist AND all of them to be negative
 * (variants sell out independently — one live variant means buyable).
 */

import { OTHER_PRODUCT_KEYS, isProductLike, pageKeysOf, refersToPage } from './jsonld.js';

export type AvailabilitySignal = 'in_stock' | 'out_of_stock';

const IN_STOCK = new Set(['instock', 'limitedavailability', 'instoreonly', 'onlineonly']);
const OUT_OF_STOCK = new Set(['outofstock', 'soldout', 'discontinued']);

/** Normalize "https://schema.org/InStock", "http://...", or bare "InStock". */
function classify(value: unknown): AvailabilitySignal | null {
  if (typeof value !== 'string') return null;
  const tail = value.trim().toLowerCase().replace(/^https?:\/\/schema\.org\//, '');
  if (IN_STOCK.has(tail)) return 'in_stock';
  if (OUT_OF_STOCK.has(tail)) return 'out_of_stock';
  return null;
}

/**
 * Other products on the page (recommendations, related items, add-ons, under
 * OTHER_PRODUCT_KEYS) don't decide this product's stock, unless one of them
 * names this page (its `url` or `@id`): a page listing itself is its own.
 */
function collectSignals(data: unknown, out: AvailabilitySignal[], underOther: boolean, pageKeys: ReadonlySet<string>): void {
  if (!data || typeof data !== 'object') return;
  if (Array.isArray(data)) {
    for (const item of data) collectSignals(item, out, underOther, pageKeys);
    return;
  }
  const obj = data as Record<string, unknown>;
  const other = underOther && !(isProductLike(obj) && refersToPage(obj, pageKeys));
  const sig = classify(obj.availability);
  if (sig && !other) out.push(sig);
  for (const [key, value] of Object.entries(obj)) {
    if (value && typeof value === 'object') collectSignals(value, out, other || OTHER_PRODUCT_KEYS.has(key), pageKeys);
  }
}

/** pageUrls: the page's requested and final URLs, so a product naming this page counts as its own. */
export function extractAvailability(html: string, pageUrls: ReadonlyArray<string | undefined> = []): AvailabilitySignal | null {
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const signals: AvailabilitySignal[] = [];
  const pageKeys = pageKeysOf(pageUrls);
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      collectSignals(JSON.parse(match[1]), signals, false, pageKeys);
    } catch {
      // Invalid JSON, skip — same tolerance as the other strategies.
    }
  }
  if (signals.length === 0) return null;
  return signals.includes('in_stock') ? 'in_stock' : 'out_of_stock';
}
