import { logger } from '../../logger.js';
import { normalizeTrackerUrl } from '../../lib/normalize-url.js';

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

/** An object's @type names, without a schema.org prefix ("http://schema.org/Product", "schema:Product"). */
function typesOf(obj: Record<string, unknown>): string[] {
  const type = obj['@type'];
  return (Array.isArray(type) ? type : [type])
    .filter((t): t is string => typeof t === 'string')
    .map(t => t.replace(/^(?:https?:\/\/schema\.org\/|schema:)/i, ''));
}

/** A product or offer of any kind: a product-like type, or anything that carries offers (a Book, a WebPage). */
export function isProductLike(obj: Record<string, unknown>): boolean {
  const offers = obj.offers;
  const hasOffers = typeof offers === 'object' && offers !== null
    ? Object.keys(offers).length > 0 // not [] or {}
    : offers !== undefined && offers !== null;
  return typesOf(obj).some(t => PRODUCT_LIKE_TYPES.has(t)) || hasOffers;
}

/** The page, for namesPage: its keys (normalizeTrackerUrl) and the URL relative references resolve against. */
export interface PageRef { keys: ReadonlySet<string>; base: string | undefined }

/** The page's URLs (final first, then requested) as a PageRef. */
export function pageRefOf(urls: ReadonlyArray<string | undefined>): PageRef {
  const keys = new Set<string>();
  for (const u of urls) {
    const k = u ? normalizeTrackerUrl(u) : null;
    if (k) keys.add(k);
  }
  return { keys, base: urls.find(u => !!u) };
}

/** Whether the object's `url` or `@id` (absolute, or relative to the page) is this page. */
function refersToPage(obj: Record<string, unknown>, page: PageRef): boolean {
  if (page.keys.size === 0) return false;
  for (const v of [obj.url, obj['@id']]) {
    // A fragment-only id ("#rec-1") is local to this document, not a page:
    // resolved, it would name this one.
    if (typeof v !== 'string' || !v.trim() || v.trim().startsWith('#')) continue;
    let abs: string;
    try {
      abs = new URL(v, page.base).href;
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(abs)) continue;
    const k = normalizeTrackerUrl(abs);
    if (k && page.keys.has(k)) return true;
  }
  return false;
}

/**
 * Whether this object, though under OTHER_PRODUCT_KEYS, is the page's own:
 * a product, or a list entry (ListItem), that names this page. Its subtree
 * then counts as the page's own again.
 */
export function namesPage(obj: Record<string, unknown>, page: PageRef): boolean {
  return (isProductLike(obj) || typesOf(obj).includes('ListItem')) && refersToPage(obj, page);
}

/**
 * True when the page's JSON-LD names products, but every one of them sits
 * under OTHER_PRODUCT_KEYS: the page lists other products (a "no longer
 * available" page with its recommendations strip, a category page) and has
 * no product of its own. The page-wide strategies would then read one of
 * those products' prices, so the extractor doesn't run them.
 *
 * Errs towards "has its own": a page stays unflagged when any product or
 * offer (isProductLike) sits outside those keys, when one under them (or
 * its list entry) names this page (`url` or `@id`, given pageUrls; relative
 * ones resolve against the first), or when any JSON-LD script
 * doesn't parse (it may hold the page's own product). A BreadcrumbList is
 * neither the page's product nor another one.
 */
export function jsonLdHasOnlyOtherProducts(html: string, pageUrls: ReadonlyArray<string | undefined> = []): boolean {
  const page = pageRefOf(pageUrls);
  const found = { own: false, other: false };
  const scan = (data: unknown, underOther: boolean): void => {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data)) {
      for (const item of data) scan(item, underOther);
      return;
    }
    const obj = data as Record<string, unknown>;
    if (typesOf(obj).includes('BreadcrumbList')) return;
    const other = underOther && !namesPage(obj, page);
    if (isProductLike(obj)) {
      if (other) found.other = true;
      else found.own = true;
    }
    for (const [key, value] of Object.entries(obj)) {
      scan(value, other || OTHER_PRODUCT_KEYS.has(key));
    }
  };
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    let data: unknown;
    try {
      data = JSON.parse(match[1]);
    } catch {
      return false; // A script we can't read may hold the page's own product.
    }
    scan(data, false);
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
