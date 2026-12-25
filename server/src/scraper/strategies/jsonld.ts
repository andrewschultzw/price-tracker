import { logger } from '../../logger.js';
import { normalizeTrackerUrl } from '../../lib/normalize-url.js';
import type { TrackerUrlCondition } from '../../db/queries.js';
import { withMatchingOffers } from './offer-condition.js';
import { jsonLdTexts } from './page-scan.js';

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

/**
 * Types that stand for a product or its offer, for jsonLdHasOnlyOtherProducts,
 * lowercase: Product and its schema.org subtypes (vehicles, drugs and
 * supplements, product groups, models and collections), the things stores
 * sell under their own types (a Book, a video game), and offers. Not
 * SoftwareApplication: an app-promo block on a soft-404 would un-flag it.
 */
const PRODUCT_LIKE_TYPES: ReadonlySet<string> = new Set([
  'product', 'productgroup', 'productmodel', 'individualproduct', 'productcollection', 'someproducts',
  'vehicle', 'car', 'motorcycle', 'busorcoach', 'motorizedbicycle', 'dietarysupplement', 'drug',
  'book', 'videogame',
  'offer', 'aggregateoffer',
]);

/**
 * An object's @type names, lowercase and without a schema.org prefix
 * ("http://schema.org/Product", "schema:Product" and "product" are all "product").
 */
function typesOf(obj: Record<string, unknown>): string[] {
  const type = obj['@type'];
  return (Array.isArray(type) ? type : [type])
    .filter((t): t is string => typeof t === 'string')
    .map(t => t.replace(/^(?:https?:\/\/schema\.org\/|schema:)/i, '').toLowerCase());
}

/** A product itself (or the group its variants are in), not an offer. */
export function isPageProduct(obj: Record<string, unknown>): boolean {
  return typesOf(obj).some(t => t !== 'offer' && t !== 'aggregateoffer' && PRODUCT_LIKE_TYPES.has(t));
}

/** A product or offer of any kind: a product-like type, or anything that carries offers (a Book, a WebPage). */
export function isProductLike(obj: Record<string, unknown>): boolean {
  const offers = obj.offers;
  const hasOffers = typeof offers === 'object' && offers !== null
    ? Object.keys(offers).length > 0 // not [] or {}
    : offers !== undefined && offers !== null;
  return typesOf(obj).some(t => PRODUCT_LIKE_TYPES.has(t)) || hasOffers;
}

/**
 * The page, for namesPage: its keys (normalizeTrackerUrl of its URLs with
 * the query left off, so the page's own variants, `?variant=`, name it too)
 * and the URL relative references resolve against.
 */
export interface PageRef { keys: ReadonlySet<string>; base: string | undefined }

/** The key of a URL with its query and fragment left off, or null. */
function pathKeyOf(u: string): string | null {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return null;
  }
  url.search = '';
  url.hash = '';
  return normalizeTrackerUrl(url.href);
}

/** Of an address, without its query and fragment. A longer one names no page. */
const MAX_PAGE_ADDRESS = 1000;

const withoutQuery = (u: string): string => u.split(/[?#]/, 1)[0];

/** The page's URLs (final first, then requested) as a PageRef. */
export function pageRefOf(urls: ReadonlyArray<string | undefined>): PageRef {
  const pages = urls.flatMap(u => (u ? [withoutQuery(u)] : [])).filter(u => u.length <= MAX_PAGE_ADDRESS);
  const keys = new Set<string>();
  for (const u of pages) {
    const k = pathKeyOf(u);
    if (k) keys.add(k);
  }
  return { keys, base: pages[0] };
}

/**
 * Whether the object's `url` or `@id` (absolute, or relative to the page) is
 * this page: the same key once the query is left off. That errs towards
 * "this page" on a store whose products differ only by query
 * (`/product?id=2`): such a page isn't flagged, and reads as on main.
 */
export function refersToPage(obj: Record<string, unknown>, page: PageRef): boolean {
  if (page.keys.size === 0) return false;
  for (const v of [obj.url, obj['@id']]) {
    // A fragment-only id ("#rec-1") is local to this document, not a page:
    // resolved, it would name this one.
    if (typeof v !== 'string' || !v.trim() || v.trim().startsWith('#')) continue;
    if (withoutQuery(v).length > MAX_PAGE_ADDRESS) continue;
    let abs: string;
    try {
      abs = new URL(v, page.base).href;
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(abs)) continue;
    const k = pathKeyOf(abs);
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
  return (isProductLike(obj) || typesOf(obj).includes('listitem')) && refersToPage(obj, page);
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
    if (typesOf(obj).includes('breadcrumblist')) return;
    const other = underOther && !namesPage(obj, page);
    if (isProductLike(obj)) {
      if (other) found.other = true;
      else found.own = true;
    }
    for (const [key, value] of Object.entries(obj)) {
      scan(value, other || OTHER_PRODUCT_KEYS.has(key));
    }
  };
  for (const text of jsonLdTexts(html)) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return false; // A script we can't read may hold the page's own product.
    }
    scan(data, false);
  }
  return found.other && !found.own;
}

/**
 * The page's JSON-LD price. With a store's condition label, a product that is
 * sold in several conditions is read at the offer matching the label
 * (offer-condition.ts); without one, at the first offer listed.
 */
export function extractFromJsonLd(html: string, label?: TrackerUrlCondition): number | null {
  for (const text of jsonLdTexts(html)) {
    try {
      const data = JSON.parse(text);
      const price = findPriceInJsonLd(label ? withMatchingOffers(data, label, 'price') : data);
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

  // A product's offers first, then @graph, then the rest: each part once.
  const first = obj['@type'] === 'Product' ? ['offers', '@graph'] : ['@graph'];
  for (const key of first) {
    const price = findPriceInJsonLd(obj[key]);
    if (price !== null) return price;
  }

  // Recurse into nested objects, except those that list other products.
  for (const [key, value] of Object.entries(obj)) {
    if (OTHER_PRODUCT_KEYS.has(key) || first.includes(key)) continue;
    if (typeof value === 'object' && value !== null) {
      const price = findPriceInJsonLd(value);
      if (price !== null) return price;
    }
  }

  return null;
}
