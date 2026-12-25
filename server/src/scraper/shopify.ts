import { getNextUserAgent } from './user-agents.js';
import { logger } from '../logger.js';
import type { ScrapeOutcome } from './extractor.js';
import type { TrackerUrlCondition } from '../db/queries.js';
import { pictureAt } from './strategies/product-picture.js';
import { matchingVariants } from './strategies/offer-condition.js';
import {
  acquireShopifySlot,
  hasShopifyHeaders,
  isShopifyHost,
  isShopifyUrl,
  markShopifyHost,
  reportShopify429,
  reportShopifyOk,
  shopifyBackoffUntil,
  ShopifyThrottledError,
} from './shopify-pool.js';

/**
 * Shopify product JSON: the fast, exact path for Shopify stores.
 *
 * Every Shopify store serves `/products/<handle>.js`, the theme's own
 * product JSON: variants with integer prices in cents and an `available`
 * flag. One small request replaces a full Chromium page load (~6s), and the
 * price is the variant's own, not whatever a price strategy finds on the
 * page (carousels, bundles, "from $X").
 *
 * extractPrice() tries this first for any URL whose path ends in
 * /products/<handle>. Every request goes through the shared Shopify rate
 * pool (shopify-pool.ts): it waits for the global gap, and none is sent
 * while the pool is backing off.
 *   - not a product URL         → null, no request
 *   - pool backing off          → ShopifyThrottledError (deferred, no
 *                                 request), unless the host is known not
 *                                 to be Shopify
 *   - 429                       → the host is Shopify; the whole pool backs
 *                                 off; ShopifyThrottledError (no page load)
 *   - 403                       → null (page path), and this host is left
 *                                 alone for its Retry-After (10 min default,
 *                                 1 h max)
 *   - 404 / HTML / wrong shape  → null; unless the host is known Shopify, it
 *                                 is skipped for a day (not Shopify)
 *   - ?variant= not in product  → null (the page reads it, as before)
 *   - no ?variant=              → the first one in stock among those whose
 *                                 name fits the store's condition label
 *                                 (offer-condition.ts), if any does
 *   - network error / 5xx /
 *     body read failure         → null, not remembered (may be transient)
 *
 * Courtesy: at most one request per check, on the seller's normal schedule;
 * no retries; a 10s timeout; no crawling of other endpoints.
 */

export const SHOPIFY_NEGATIVE_CACHE_MS = 24 * 60 * 60 * 1000;
const BLOCKED_DEFAULT_BACKOFF_MS = 10 * 60 * 1000;
const BLOCKED_MAX_BACKOFF_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_CHARS = 2_000_000;
const PRICE_MIN = 0.01;
const PRICE_MAX = 999_999;

export interface ShopifyProductRef {
  origin: string;
  handle: string;
  /** Numeric variant id from ?variant=, if any. */
  variantId: string | null;
}

/**
 * The store origin, product handle and requested variant of a Shopify-style
 * product URL (/products/<handle>, optionally under a collection or locale
 * prefix), or null for any other URL.
 */
export function shopifyProductRef(url: string): ShopifyProductRef | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const m = u.pathname.match(/\/products\/([A-Za-z0-9][A-Za-z0-9_%-]*)\/?$/);
  if (!m) return null;
  const variant = u.searchParams.get('variant');
  return {
    origin: u.origin,
    handle: m[1],
    variantId: variant && /^\d+$/.test(variant) ? variant : null,
  };
}

interface ShopifyVariant {
  id: number;
  title: string | null;
  price: number;
  available: boolean;
  featured_image?: { src?: unknown } | null;
}

interface ShopifyProduct {
  title: string;
  featured_image?: unknown;
  variants: ShopifyVariant[];
}

function asShopifyProduct(data: unknown): ShopifyProduct | null {
  if (!data || typeof data !== 'object') return null;
  const p = data as Record<string, unknown>;
  if (typeof p.id !== 'number' || typeof p.title !== 'string' || !Array.isArray(p.variants)) return null;
  if (p.variants.length === 0) return null;
  for (const v of p.variants as Record<string, unknown>[]) {
    if (!v || typeof v.id !== 'number' || !Number.isInteger(v.price) || typeof v.available !== 'boolean') {
      return null;
    }
  }
  return p as unknown as ShopifyProduct;
}

/** host → epoch ms before which we don't ask it for product JSON again. */
const skipUntil = new Map<string, number>();

/**
 * True when a check of `url` will go to the Shopify pool: a known Shopify
 * store, or a product URL whose host isn't currently known not to be
 * Shopify (it will try the product JSON first).
 */
export function usesShopifyPool(url: string, now: number = Date.now()): boolean {
  if (isShopifyUrl(url)) return true;
  const ref = shopifyProductRef(url);
  if (!ref) return false;
  const until = skipUntil.get(new URL(ref.origin).hostname);
  return until === undefined || now >= until;
}

export function _resetShopifyCacheForTests(): void {
  skipUntil.clear();
}

function sameSite(a: string, b: string): boolean {
  const strip = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return strip(a) === strip(b);
}

function retryAfterMs(header: string | null): number {
  const secs = header && /^\d+$/.test(header.trim()) ? Number(header.trim()) * 1000 : NaN;
  const ms = Number.isFinite(secs) && secs > 0 ? secs : BLOCKED_DEFAULT_BACKOFF_MS;
  return Math.min(ms, BLOCKED_MAX_BACKOFF_MS);
}

export interface ShopifyDeps {
  fetchFn?: typeof fetch;
  now?: number;
  /** The store's condition label; new when absent. */
  condition?: TrackerUrlCondition;
  /** Pool gap wait; injectable so tests don't really sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Read the product's price from Shopify's product JSON. Returns an
 * ExtractionResult / OutOfStockResult, or null to fall through to the page
 * pipeline. Throws only ShopifyThrottledError (the Shopify pool is backing
 * off: defer the check, don't load the page).
 */
export async function tryShopifyProduct(url: string, deps: ShopifyDeps = {}): Promise<ScrapeOutcome | null> {
  const ref = shopifyProductRef(url);
  if (!ref) return null;
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? Date.now();
  const host = new URL(ref.origin).hostname;

  const until = skipUntil.get(host);
  if (until !== undefined && now < until) return null;

  // Backing off: this product URL is deferred (throws) even if its host
  // isn't known as Shopify yet. After a restart no host is known, and
  // letting those fall through to page loads would send a Chromium burst
  // to Shopify's edge mid-backoff. Hosts known not to be Shopify returned
  // above (skipUntil) and never get here.
  await acquireShopifySlot({ now: deps.now === undefined ? undefined : () => now, sleep: deps.sleep });

  const jsonUrl = `${ref.origin}/products/${ref.handle}.js`;
  let res: Response;
  try {
    res = await fetchFn(jsonUrl, {
      headers: {
        'User-Agent': getNextUserAgent(),
        Accept: 'application/json, text/javascript, */*;q=0.1',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn({ host, err: err instanceof Error ? err.message : String(err) }, 'Shopify product JSON fetch failed; using the page');
    return null;
  }
  // The slot wait and the fetch take time: backoffs and caches start from
  // when the answer came, not from when this call began.
  const at = deps.now ?? Date.now();

  if (res.status === 429) {
    // Shopify's edge limits a client across all stores: back off the pool,
    // and don't hammer through it with a page load.
    markShopifyHost(host);
    reportShopify429(res.headers.get('retry-after'), at);
    throw new ShopifyThrottledError(shopifyBackoffUntil(at) ?? at);
  }
  if (res.status === 403) {
    skipUntil.set(host, at + retryAfterMs(res.headers.get('retry-after')));
    logger.info({ host, status: res.status }, 'Shopify product JSON blocked; using the page');
    return null;
  }

  if (hasShopifyHeaders(Object.fromEntries(res.headers))) markShopifyHost(host);

  const notShopify = (why: string) => {
    // A known Shopify store answering 404 is about this product, not the host.
    if (!isShopifyHost(host)) skipUntil.set(host, at + SHOPIFY_NEGATIVE_CACHE_MS);
    logger.info({ host, status: res.status, why }, 'No Shopify product JSON for this URL; using the page');
    return null;
  };

  if (res.status >= 500) {
    // Server trouble: not a verdict on the host.
    logger.warn({ host, status: res.status }, 'Shopify product JSON server error; using the page');
    return null;
  }
  if (!res.ok) return notShopify('status');
  // A redirect to some other site is not this store's product.
  if (res.url && !sameSite(new URL(res.url).hostname, host)) return notShopify('redirected off-site');

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    // A timeout or reset mid-body says nothing about the host: don't cache.
    logger.warn({ host, err: err instanceof Error ? err.message : String(err) }, 'Shopify product JSON read failed; using the page');
    return null;
  }
  if (text.length > MAX_BODY_CHARS) return notShopify('too large');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return notShopify('not JSON');
  }
  const product = asShopifyProduct(data);
  if (!product) return notShopify('not a Shopify product');
  markShopifyHost(host);
  reportShopifyOk(at);

  // A ?variant= the product no longer has (variants recreated): don't guess
  // another variant's price; let the page pipeline read it as before.
  const requested = ref.variantId ? product.variants.find(v => String(v.id) === ref.variantId) : undefined;
  if (ref.variantId && !requested) {
    logger.warn({ host, variantId: ref.variantId }, 'Shopify product JSON lacks the requested variant; using the page');
    return null;
  }
  const firstOf = (variants: ShopifyVariant[]) => variants.find(v => v.available) ?? variants[0];
  const variant = requested ?? firstOf(matchingVariants(product.variants, deps.condition ?? 'new'));
  // What was read before conditions were told apart (ExtractionResult.otherOfferPrice).
  const listed = requested ?? firstOf(product.variants);
  const title = variant.title && variant.title !== 'Default Title'
    ? `${product.title} - ${variant.title}`
    : product.title;

  // Sent on to another product on the same site: not this one's picture.
  const moved = !!res.url && !new URL(res.url).pathname.toLowerCase().endsWith(`/products/${ref.handle}.js`.toLowerCase());
  const image = moved ? null : pictureAt(variant.featured_image?.src ?? product.featured_image, url, true);
  const picture = image ? { picture: image } : {};

  if (!variant.available) {
    return { outOfStock: true, finalUrl: url, title, ...picture };
  }
  const price = Math.round(variant.price) / 100;
  if (price < PRICE_MIN || price > PRICE_MAX) {
    logger.warn({ host, price }, 'Shopify product JSON price outside sanity range; using the page');
    return null;
  }
  logger.info({ host, price, variantId: variant.id }, 'Price extracted from Shopify product JSON');
  return {
    price, currency: 'USD', strategy: 'shopify-json', finalUrl: url, title,
    ...(listed.price !== variant.price ? { otherOfferPrice: Math.round(listed.price) / 100 } : {}),
    ...picture,
  };
}
