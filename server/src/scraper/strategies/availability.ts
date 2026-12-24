/**
 * Availability extraction (back-in-stock, phase 4). Positive signals only:
 * schema.org offer availability inside JSON-LD blocks. No signal → null,
 * and the caller leaves the stored state untouched — a scrape FAILURE must
 * never read as out-of-stock.
 *
 * Multi-offer semantics: a product with any purchasable offer is in stock;
 * out_of_stock requires signals to exist AND all of them to be negative
 * (variants sell out independently — one live variant means buyable).
 *
 * With a store's condition label, only the offers matching it count
 * (offer-condition.ts): a refurbished one in stock doesn't make a sold-out new
 * one buyable. When a product's matching offers say nothing about stock, all of
 * that product's offers count, as without a label. So a page that reads as
 * out of stock without the label always does with it, and another product on
 * the page never decides alone.
 */

import type { TrackerUrlCondition } from '../../db/queries.js';
import { OTHER_PRODUCT_KEYS, namesPage, pageRefOf, type PageRef } from './jsonld.js';
import { classifyAvailability, withMatchingOffers, type AvailabilitySignal } from './offer-condition.js';

export type { AvailabilitySignal };

/**
 * Other products on the page (recommendations, related items, add-ons, under
 * OTHER_PRODUCT_KEYS) don't decide this product's stock, unless one of them
 * (or its list entry) names this page (`url` or `@id`, jsonld.ts namesPage):
 * a page listing itself is its own.
 */
function collectSignals(data: unknown, out: AvailabilitySignal[], underOther: boolean, page: PageRef): void {
  if (!data || typeof data !== 'object') return;
  if (Array.isArray(data)) {
    for (const item of data) collectSignals(item, out, underOther, page);
    return;
  }
  const obj = data as Record<string, unknown>;
  const other = underOther && !namesPage(obj, page);
  const sig = classifyAvailability(obj.availability);
  if (sig && !other) out.push(sig);
  for (const [key, value] of Object.entries(obj)) {
    if (value && typeof value === 'object') collectSignals(value, out, other || OTHER_PRODUCT_KEYS.has(key), page);
  }
}

/** pageUrls: the page's final and requested URLs, so a product naming this page counts as its own. */
export function extractAvailability(
  html: string,
  pageUrls: ReadonlyArray<string | undefined> = [],
  label?: TrackerUrlCondition,
): AvailabilitySignal | null {
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const signals: AvailabilitySignal[] = [];
  const page = pageRefOf(pageUrls);
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      const data: unknown = JSON.parse(match[1]);
      collectSignals(label ? withMatchingOffers(data, label, 'stock') : data, signals, false, page);
    } catch {
      // Invalid JSON, skip — same tolerance as the other strategies.
    }
  }
  if (signals.length === 0) return null;
  return signals.includes('in_stock') ? 'in_stock' : 'out_of_stock';
}
