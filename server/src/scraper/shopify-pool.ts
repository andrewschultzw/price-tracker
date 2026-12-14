import { config } from '../config.js';
import { logger } from '../logger.js';
import { ScrapeError } from './retry.js';
import { isoMinuteCeil } from '../lib/instant-text.js';

/**
 * One shared rate pool for every Shopify-hosted store.
 *
 * Shopify's edge rate-limits by client across all its stores (a 429
 * "local_rate_limited" from one store came with 429s from unrelated Shopify
 * stores on the same egress IP). So the scraper treats every Shopify store
 * as one pool:
 *   - a global minimum gap between requests to Shopify stores (product JSON
 *     or a page load), reserved synchronously so concurrent checks queue;
 *   - on any 429 from a Shopify store, the whole pool backs off: for the
 *     Retry-After if given, else exponentially (base, 2×, 4× … up to the
 *     cap). A success resets the exponent;
 *   - while backing off, no request goes to a known Shopify store at all;
 *     the check is deferred (ShopifyThrottledError), not failed.
 *
 * "Known Shopify" is learned from responses (a valid product JSON, Shopify
 * storefront headers, or a 429 on a /products/<handle>.js URL) and kept in
 * memory. A process restart forgets the known hosts and any running
 * backoff: the next Shopify request (a product JSON, tried first) meets the
 * limit again, if it's still on, and starts a new backoff from the base.
 * Limits are env-configurable (config.ts); invalid values use the defaults.
 */

const knownHosts = new Set<string>();
let nextSlotAt = 0;
let backoffUntil = 0;
let strikes = 0;

const warnedSettings = new Set<string>();

/** A positive, finite setting, or the default (a bad env value must never switch the pool off). */
function positive(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (Number.isFinite(value) && value > 0) return value;
  if (!warnedSettings.has(name)) {
    warnedSettings.add(name);
    logger.warn({ setting: name, value: String(value), using: fallback }, 'Invalid Shopify pool setting; using the default');
  }
  return fallback;
}

export function shopifyPoolSettings(): { minGapMs: number; backoffBaseMs: number; backoffMaxMs: number } {
  return {
    minGapMs: positive(config.shopifyMinGapMs, 5000, 'SHOPIFY_MIN_GAP_MS'),
    backoffBaseMs: positive(config.shopifyBackoffBaseMs, 60_000, 'SHOPIFY_BACKOFF_BASE_MS'),
    backoffMaxMs: positive(config.shopifyBackoffMaxMs, 3_600_000, 'SHOPIFY_BACKOFF_MAX_MS'),
  };
}

function normHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

export function markShopifyHost(host: string): void {
  const h = normHost(host);
  if (!knownHosts.has(h)) {
    knownHosts.add(h);
    logger.info({ host: h }, 'Learned Shopify-hosted store');
  }
}

export function isShopifyHost(host: string): boolean {
  return knownHosts.has(normHost(host));
}

/** True for a URL whose host is a known Shopify store. Invalid URLs: false. */
export function isShopifyUrl(url: string): boolean {
  try {
    return isShopifyHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Shopify storefront response headers (present on normal storefront pages). */
export function hasShopifyHeaders(headers: Record<string, string>): boolean {
  if (headers['x-shopid'] || headers['x-sorting-hat-shopid']) return true;
  return /shopify/i.test(headers['powered-by'] || '');
}

/** Epoch ms the pool's backoff ends, or null when not backing off. */
export function shopifyBackoffUntil(now: number = Date.now()): number | null {
  return backoffUntil > now ? backoffUntil : null;
}

/**
 * A check deferred because the Shopify pool is backing off. Not a failure.
 * The message names an instant, not "in N minutes": it is stored as the
 * seller's last_error and read later. The instant is ISO-8601 UTC
 * (`retryAt`), which the web client shows in the viewer's local time and
 * plain-text channels show as UTC (lib/instant-text.ts).
 */
export class ShopifyThrottledError extends ScrapeError {
  /** The retry instant, rounded up to the minute, as ISO-8601 UTC. */
  public readonly retryAt: string;

  constructor(public readonly until: number) {
    const retryAt = isoMinuteCeil(until);
    super(
      `Shopify is limiting our checks right now; we'll retry after ${retryAt}.`,
      false,
      429,
      false,
      'blocked',
    );
    this.name = 'ShopifyThrottledError';
    this.retryAt = retryAt;
  }
}

export interface PoolDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Wait for this caller's turn to send one request to a Shopify store.
 * Throws ShopifyThrottledError if the pool is backing off, before or after
 * the wait.
 */
export async function acquireShopifySlot(deps: PoolDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const t = now();
  const until = shopifyBackoffUntil(t);
  if (until !== null) throw new ShopifyThrottledError(until);

  // Reserve a slot synchronously so concurrent callers each get their own.
  const slot = Math.max(t, nextSlotAt);
  nextSlotAt = slot + shopifyPoolSettings().minGapMs;
  if (slot > t) await sleep(slot - t);

  const after = now();
  const untilAfter = shopifyBackoffUntil(after);
  if (untilAfter !== null) throw new ShopifyThrottledError(untilAfter);
}

function parseRetryAfterMs(header: string | null | undefined, now: number): number | null {
  if (!header) return null;
  const v = header.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const date = Date.parse(v);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * A Shopify store answered 429: back off the whole pool. 429s from requests
 * already in flight when a backoff started are the same event: they can
 * lengthen it (a longer Retry-After) but don't add a strike.
 */
export function reportShopify429(retryAfter: string | null | undefined, now: number = Date.now()): void {
  const { backoffBaseMs, backoffMaxMs } = shopifyPoolSettings();
  const alreadyBackingOff = backoffUntil > now;
  const given = parseRetryAfterMs(retryAfter, now);
  const hasGiven = given !== null && given > 0;
  if (alreadyBackingOff && !hasGiven) return; // a straggler; the backoff already covers it
  const wait = Math.min(hasGiven ? given : backoffBaseMs * 2 ** strikes, backoffMaxMs);
  if (!alreadyBackingOff) strikes++;
  backoffUntil = Math.max(backoffUntil, now + wait);
  logger.warn(
    { retryAfter: retryAfter ?? null, backoffMs: wait, until: new Date(backoffUntil).toISOString(), strikes },
    'Shopify rate limit hit; backing off all Shopify stores',
  );
}

/**
 * Feed a page load's response to the pool: learn Shopify from its headers;
 * for a known Shopify store, a 429 backs off the pool and throws
 * ShopifyThrottledError, and a success resets the backoff exponent.
 */
export function noteShopifyPageResponse(
  url: string,
  status: number,
  headers: Record<string, string>,
  now: number = Date.now(),
): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return;
  }
  if (hasShopifyHeaders(headers)) markShopifyHost(host);
  if (!isShopifyHost(host)) return;
  if (status === 429) {
    reportShopify429(headers['retry-after'], now);
    throw new ShopifyThrottledError(shopifyBackoffUntil(now) ?? now);
  }
  if (status < 400) reportShopifyOk(now);
}

/**
 * A Shopify request succeeded: the next 429 starts from the base backoff.
 * Ignored during a backoff (a request that was already in flight).
 */
export function reportShopifyOk(now: number = Date.now()): void {
  if (backoffUntil > now) return;
  strikes = 0;
}

export function _resetShopifyPoolForTests(): void {
  knownHosts.clear();
  nextSlotAt = 0;
  backoffUntil = 0;
  strikes = 0;
}
