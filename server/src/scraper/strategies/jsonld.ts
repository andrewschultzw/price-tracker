import { logger } from '../../logger.js';

/**
 * JSON-LD properties that hold OTHER products: a recommendations strip or a
 * category list (ItemList.itemListElement), related, similar and accessory
 * products, products this one is consumed by, and an Offer's add-ons. A
 * Product or Offer found under one of these isn't the page's product, so
 * neither the price walk nor the title walk (product-title.ts) goes in.
 * @graph and mainEntity (the page's own product) and other containers are
 * still walked.
 */
export const OTHER_PRODUCT_KEYS: ReadonlySet<string> = new Set([
  'itemListElement', 'isRelatedTo', 'isSimilarTo', 'isAccessoryOrSparePartFor', 'isConsumableFor', 'addOn',
]);

/** Types that stand for a product or its offer, for jsonLdHasOnlyOtherProducts. */
const PRODUCT_LIKE_TYPES: ReadonlySet<string> = new Set([
  'Product', 'ProductGroup', 'ProductModel', 'IndividualProduct', 'Offer', 'AggregateOffer',
]);

function isProductLike(obj: Record<string, unknown>): boolean {
  const type = obj['@type'];
  const types = Array.isArray(type) ? type : [type];
  return types.some(t => typeof t === 'string' && PRODUCT_LIKE_TYPES.has(t));
}

/**
 * True when the page's JSON-LD names products, but every one of them sits
 * under OTHER_PRODUCT_KEYS: the page lists other products (a "no longer
 * available" page with its recommendations strip, a category page) and has
 * no product of its own. The page-wide strategies would then read one of
 * those products' prices, so the extractor doesn't run them. Any product or
 * offer outside those keys, of any product type, counts as the page's own.
 */
export function jsonLdHasOnlyOtherProducts(html: string): boolean {
  const found = { own: false, other: false };
  const scan = (data: unknown, underOther: boolean): void => {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data)) {
      for (const item of data) scan(item, underOther);
      return;
    }
    const obj = data as Record<string, unknown>;
    if (isProductLike(obj)) {
      if (underOther) found.other = true;
      else found.own = true;
    }
    for (const [key, value] of Object.entries(obj)) {
      scan(value, underOther || OTHER_PRODUCT_KEYS.has(key));
    }
  };
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      scan(JSON.parse(match[1]), false);
    } catch {
      // Invalid JSON, skip, as the price walk does.
    }
  }
  return found.other && !found.own;
}

export function extractFromJsonLd(html: string): number | null {
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;

  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      const data = JSON.parse(match[1]);
      const price = findPriceInJsonLd(data);
      if (price !== null) return price;
    } catch {
      // Invalid JSON, skip
    }
  }
  return null;
}

function findPriceInJsonLd(data: unknown): number | null {
  if (!data || typeof data !== 'object') return null;

  if (Array.isArray(data)) {
    for (const item of data) {
      const price = findPriceInJsonLd(item);
      if (price !== null) return price;
    }
    return null;
  }

  const obj = data as Record<string, unknown>;

  // Direct offer price
  if (obj['@type'] === 'Offer' || obj['@type'] === 'AggregateOffer') {
    const p = obj.price ?? obj.lowPrice;
    if (p !== undefined) {
      const parsed = parseFloat(String(p));
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
  }

  // Product with offers
  if (obj['@type'] === 'Product') {
    const offers = obj.offers;
    if (offers) {
      const price = findPriceInJsonLd(offers);
      if (price !== null) return price;
    }
  }

  // @graph array
  if (obj['@graph']) {
    const price = findPriceInJsonLd(obj['@graph']);
    if (price !== null) return price;
  }

  // Recurse into nested objects, except those that list other products.
  for (const [key, value] of Object.entries(obj)) {
    if (OTHER_PRODUCT_KEYS.has(key)) continue;
    if (typeof value === 'object' && value !== null) {
      const price = findPriceInJsonLd(value);
      if (price !== null) return price;
    }
  }

  return null;
}
