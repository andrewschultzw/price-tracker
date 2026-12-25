import type { TrackerUrlCondition } from '../db/queries.js';
import { fetchPageContent, type SeenAt } from './browser.js';
import { tryShopifyProduct } from './shopify.js';
import { extractFromJsonLd, jsonLdHasOnlyOtherProducts } from './strategies/jsonld.js';
import { extractFromMicrodata } from './strategies/microdata.js';
import { extractFromOpenGraph } from './strategies/opengraph.js';
import { extractFromCssPatterns, extractFromAmazonPriceBlock, isAmazonCurrentlyUnavailable } from './strategies/css-patterns.js';
import { extractFromRegex } from './strategies/regex.js';
import { extractWithCssSelector } from './strategies/css-selector.js';
import { extractProductMarkupTitle, extractProductTitle } from './strategies/product-title.js';
import { extractProductPicture, type PagePicture } from './strategies/product-picture.js';
import { extractAvailability } from './strategies/availability.js';
import { withRetry, ScrapeError } from './retry.js';
import { aiFallbackExtract, failureKindForPageKind, AI_FALLBACK_SOURCE } from './ai-fallback.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { canonicalHref } from '../lib/log-url.js';
import { normalizeTrackerUrl } from '../lib/normalize-url.js';
import { sameShop } from '../lib/same-shop.js';
import {
  assertAllowedUrl,
  EgressBlockedError,
  egressFetch,
  PUBLIC_ONLY,
  type EgressFetchInit,
  type EgressPolicy,
} from '../net/egress.js';

export interface ExtractionResult {
  price: number;
  currency: string;
  /** An AI-fallback read only: the currency code the model gave, or null when it gave none. */
  modelCurrency?: string | null;
  strategy: string;
  finalUrl: string;
  /**
   * The page the price was read on, as the fetcher saw it: the server's
   * page load reports where the page was when its HTML was read (a script
   * can move it after the navigation response, finalUrl), and the user-CSS-
   * selector path where its load landed (its finalUrl is the requested URL;
   * see its debt line). Null when it can't say. Public prices count the
   * price only on this page. Absent (the patient browser, Shopify): finalUrl.
   */
  readOnUrl?: string | null;
  /**
   * Set when the page sells the product in several conditions and the store's
   * label picked another offer than the one listed first (or the lowest of a
   * price range): that offer's price. Older builds read it whatever the
   * label, so a store whose last price is this one hasn't dropped to
   * `price`; a different offer is being read (scheduler/cron.ts).
   */
  otherOfferPrice?: number;
  /**
   * Product name from the page's structured data (JSON-LD name → og:title →
   * <title>), boilerplate-stripped. Null when nothing trustworthy was found
   * and on the user-CSS-selector fast path (which never fetches raw HTML).
   * Consumed by the share-flow name autofill via POST /test-scrape.
   */
  title: string | null;
  /** The picture the page names for the product, if any (strategies/product-picture.ts). */
  picture?: PagePicture | null;
}

/**
 * A successful scrape of a page that is affirmatively OUT OF STOCK (phase 4):
 * Amazon's "Currently unavailable" block, or JSON-LD offers all reporting
 * OutOfStock/SoldOut/Discontinued. Distinct from a scrape FAILURE — the page
 * loaded and told us the product state; there is just no purchasable price.
 * Any parsed price on such a page (cached list price) is deliberately
 * discarded rather than recorded.
 */
export interface OutOfStockResult {
  outOfStock: true;
  finalUrl: string;
  /** Null, too, when the page was no longer at finalUrl when it was read. */
  title: string | null;
  /** Only from the product's own data, and only if the page was still at finalUrl when it was read. */
  picture?: PagePicture | null;
}

export type ScrapeOutcome = ExtractionResult | OutOfStockResult;

export function isOutOfStock(r: ScrapeOutcome): r is OutOfStockResult {
  return 'outOfStock' in r && r.outOfStock === true;
}

/**
 * Hosts where the page-wide regex fallback in strategies/regex.ts is unsafe.
 *
 * Amazon coupon, financing, and rewards copy ("Save $10 with coupon",
 * "as low as $10/mo with Affirm", "$10 off your first order", "earn up to
 * $10/month") reliably resolves to "$10" via the regex strategy's
 * frequency-mode tiebreaker. When all structured strategies fail (bot
 * challenge, sparse short-link preview, layout drift), the page-wide
 * regex returns $10 and the system reports a phantom price drop. Five
 * false Discord alerts fired this way on 2026-04-27 before this guard
 * was added.
 *
 * Same philosophy as isAmazonCurrentlyUnavailable above — fail loud, do
 * not guess. Non-Amazon retailers without structured data still depend
 * on the regex fallback (Newegg has its own scoping in regex.ts), so the
 * bypass is intentionally narrow.
 *
 * Matches:
 *   - amazon.com / amazon.co.uk / amazon.de / smile.amazon.com / etc.
 *   - a.co (short-link host before redirect resolves)
 *   - amzn.to (short-link host before redirect resolves)
 *   - amzn.eu (short-link host before redirect resolves)
 *   - homedepot.com: its store-card promo ("Pay $X after $25 OFF ...")
 *     sits on every product page and the regex reads it as the price.
 *     Home Depot ships JSON-LD, so the structured strategies cover it.
 */
export function isPageWideRegexUnsafeHost(host: string): boolean {
  return isAmazonHost(host) || /(?:^|\.)homedepot\.com$/i.test(host);
}

function isAmazonHost(host: string): boolean {
  return /(?:^|\.)amazon\.[a-z.]+$|^a\.co$|^amzn\.to$|^amzn\.eu$/i.test(host);
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Parse a price string like "$1,234.56" or "1234.56" into a number.
 */
export function parsePrice(text: string): number | null {
  if (!text) return null;
  // Remove everything except digits, dots, and commas
  const cleaned = text.replace(/[^0-9.,]/g, '');
  if (!cleaned) return null;

  // Handle comma as thousands separator: "1,234.56" -> "1234.56"
  // Handle comma as decimal: "1234,56" -> "1234.56" (European)
  let normalized: string;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    // Both present: comma is thousands separator
    normalized = cleaned.replace(/,/g, '');
  } else if (cleaned.includes(',')) {
    // Only comma: could be thousands (1,234) or decimal (12,34)
    const parts = cleaned.split(',');
    if (parts[parts.length - 1].length === 2 && parts.length === 2) {
      // European decimal: 12,34
      normalized = cleaned.replace(',', '.');
    } else {
      // Thousands separator: 1,234
      normalized = cleaned.replace(/,/g, '');
    }
  } else {
    normalized = cleaned;
  }

  const price = parseFloat(normalized);
  if (isNaN(price) || price <= 0) return null;
  return Math.round(price * 100) / 100;
}

/**
 * Extract price from a URL using the pipeline of strategies.
 */
export interface ExtractOptions {
  /** The seller being checked. Enables the AI fallback (capped per seller);
   *  omitted by the share-flow test-scrape, which never calls the model. */
  sellerId?: number;
  /** The store's condition label: which offer to read on a page that sells
   *  the product in several (strategies/offer-condition.ts). New when absent. */
  condition?: TrackerUrlCondition;
  /** Where the requests may go: the tracker owner's (net/egress.ts).
   *  Defaults to public addresses only. */
  policy?: EgressPolicy;
  /** The link may not lead to another shop: then nothing is read (kind left_shop). */
  sameShopOnly?: boolean;
  /** A page that fails isn't tried again after this moment (epoch ms). */
  retryUntil?: number;
}

export async function extractPrice(
  url: string,
  cssSelector?: string | null,
  opts: ExtractOptions = {},
): Promise<ScrapeOutcome> {
  const policy = opts.policy ?? PUBLIC_ONLY;
  // http(s) only, for everyone (no file:, data:, ...), and for non-admins a
  // host that resolves to public addresses. Redirects, DNS changes and
  // subresources are checked again as they happen (egress.ts, egress-proxy.ts).
  await assertAllowedUrl(url, policy);
  // The parser's own form from here on (it parsed above): errors that quote
  // it then hold no raw spaces or quotes, so the logger can cut them whole.
  url = canonicalHref(url);

  // Asked at every address the page is seen at: where a redirect or a script
  // took it. (The Shopify JSON below is only ever the link's own site's.)
  const seenAt: SeenAt | undefined = opts.sameShopOnly
    ? at => { if (!sameShop(url, at)) throw new ScrapeError('The link led to another shop', false, undefined, false, 'left_shop'); }
    : undefined;

  // If user provided a CSS selector, try that first with a separate page load
  if (cssSelector) {
    logger.debug({ url, strategy: 'css-selector' }, 'Trying user CSS selector');
    const found = await extractWithCssSelector(url, cssSelector, policy, ...(seenAt ? [seenAt] : []));
    if (found !== null) {
      // TODO(debt): finalUrl is the requested URL, not the loaded one (tasks/todo.md).
      return {
        price: found.price, currency: 'USD', strategy: 'css-selector', finalUrl: url,
        readOnUrl: found.readOnUrl === null ? null : canonicalHref(found.readOnUrl), title: found.title,
        ...(found.picture ? { picture: found.picture } : {}),
      };
    }
    logger.debug({ url }, 'User CSS selector failed, falling back to pipeline');
  }

  // Shopify stores: one small product-JSON request instead of a Chromium
  // page load, with the exact variant price. Null (not Shopify, 403, error)
  // falls through to the page pipeline below; ShopifyThrottledError (the
  // shared Shopify pool is backing off) defers the whole check.
  const shopify = await tryShopifyProduct(url, {
    condition: opts.condition,
    // Shopify's call passes only plain-object headers, a signal and redirect.
    fetchFn: (u, init) => egressFetch(String(u), (init ?? {}) as EgressFetchInit, policy),
  });
  if (shopify) return shopify;

  // Fetch page content with retry/backoff on transient failures. The
  // classifier only retries ScrapeErrors marked retryable (network errors,
  // timeouts, 5xx) plus unknown error types (browser context crashes and
  // similar). Deterministic failures like 4xx fail fast.
  const fetched = await withRetry(
    () => fetchPageContent(url, policy, ...(seenAt ? [seenAt] : [])),
    {
      maxRetries: config.scrapeMaxRetries,
      baseDelayMs: config.scrapeRetryBaseMs,
      retryUntil: opts.retryUntil,
      isRetryable: (err) => (err instanceof ScrapeError ? err.retryable : !(err instanceof EgressBlockedError)),
      onRetry: (err, attempt, delayMs) => {
        logger.warn(
          { url, attempt, delayMs, err: err instanceof Error ? err.message : String(err) },
          'Retrying scrape after transient failure',
        );
      },
    },
  );
  return extractFromHtml(fetched.html, fetched.finalUrl, { ...opts, requestedUrl: url, readOnUrl: fetched.readOnUrl });
}

export interface ExtractFromHtmlOptions extends ExtractOptions {
  /** The URL that was asked for, when it differs from finalUrl (redirects).
   *  Host rules (the regex guard) check both. */
  requestedUrl?: string;
  /** Where the HTML was read, when the fetcher reports it (FetchResult);
   *  passed on as the price's readOnUrl. */
  readOnUrl?: string | null;
}

/**
 * The extraction pipeline after the page is loaded: out-of-stock signals,
 * the structured strategies, the page-wide regex where safe, then the AI
 * fallback. Used by extractPrice for pages the server loads itself, and for
 * pages the patient browser loads and posts back (scheduler/browser-box.ts).
 */
export async function extractFromHtml(
  html: string,
  finalUrl: string,
  opts: ExtractFromHtmlOptions = {},
): Promise<ScrapeOutcome> {
  finalUrl = canonicalHref(finalUrl);
  const url = canonicalHref(opts.requestedUrl ?? finalUrl);
  // Attached to a price only when the fetcher reported where it read.
  const readOn = opts.readOnUrl === undefined
    ? {}
    : { readOnUrl: opts.readOnUrl === null ? null : canonicalHref(opts.readOnUrl) };

  // Affirmative out-of-stock (phase 4) — a HEALTHY outcome, not an error.
  // Amazon "Currently unavailable" short-circuits before the price pipeline
  // for the same reason it always did (the JetKVM regression: fallbacks grab
  // a sponsored-carousel price on these pages); JSON-LD offers unanimously
  // reporting OutOfStock/SoldOut/Discontinued mean the same thing on
  // structured-data retailers. Previously the Amazon case THREW, which sent
  // OOS products down the consecutive-failures path to auto-pause — killing
  // exactly the tracker you want alive for the restock.
  // A page whose JSON-LD lists only other products (a "no longer available"
  // page showing recommendations) has no product of its own: the page-wide
  // strategies would read a recommendation's price, and its <title> names
  // the error, not a product.
  const pageUrls = [finalUrl, url];
  const noOwnProduct = jsonLdHasOnlyOtherProducts(html, pageUrls);
  const condition = opts.condition ?? 'new';
  const titleOf = noOwnProduct ? extractProductMarkupTitle : extractProductTitle;
  const picture = noOwnProduct ? null : extractProductPicture(html, finalUrl, true);

  if (isAmazonCurrentlyUnavailable(html) || extractAvailability(html, pageUrls, condition) === 'out_of_stock') {
    logger.info({ url }, 'Product is out of stock (affirmative page signal)');
    // A script may have moved the page on: then the title and the picture are another page's.
    const moved = opts.readOnUrl !== undefined
      && (opts.readOnUrl === null || normalizeTrackerUrl(opts.readOnUrl) !== normalizeTrackerUrl(finalUrl));
    return { outOfStock: true, finalUrl, title: moved ? null : titleOf(html), ...(picture?.fromProduct && !moved ? { picture } : {}) };
  }

  const regexUnsafe =
    isPageWideRegexUnsafeHost(safeHostname(finalUrl)) ||
    isPageWideRegexUnsafeHost(safeHostname(url));
  const onAmazonHost = isAmazonHost(safeHostname(finalUrl)) || isAmazonHost(safeHostname(url));

  const strategies: { name: string; fn: () => number | null }[] = [
    { name: 'json-ld', fn: () => extractFromJsonLd(html, condition) },
    // TODO(debt): on a noOwnProduct page microdata still runs, and it reads
    // the first itemprop="price" anywhere, a recommendation card's too
    // (tasks/todo.md).
    { name: 'microdata', fn: () => extractFromMicrodata(html) },
    { name: 'opengraph', fn: () => extractFromOpenGraph(html) },
  ];
  if (noOwnProduct) {
    // On Amazon only its own price block (single-instance ids), which can't
    // be a recommendation card. Elsewhere nothing page-wide: the generic
    // selectors, other stores' class patterns and the regex can all land
    // on a card.
    if (onAmazonHost) strategies.push({ name: 'css-patterns', fn: () => extractFromAmazonPriceBlock(html) });
  } else {
    strategies.push({ name: 'css-patterns', fn: () => extractFromCssPatterns(html) });
    // Page-wide regex fallback runs only where it is safe. See
    // isPageWideRegexUnsafeHost above for the rationale.
    if (!regexUnsafe) {
      strategies.push({ name: 'regex', fn: () => extractFromRegex(html) });
    }
  }

  for (const { name, fn } of strategies) {
    logger.debug({ url, strategy: name }, 'Trying extraction strategy');
    const price = fn();
    if (price !== null) {
      logger.info({ url, strategy: name, price }, 'Price extracted');
      // Sanity check: reject obviously wrong prices
      if (price < 0.01 || price > 999999) {
        logger.warn({ url, strategy: name, price }, 'Price outside sanity range, skipping');
        continue;
      }
      const listed = name === 'json-ld' ? extractFromJsonLd(html) : null;
      const other = listed !== null && listed !== price ? { otherOfferPrice: listed } : {};
      return { price, currency: 'USD', strategy: name, finalUrl, ...readOn, ...other, title: titleOf(html), ...(picture ? { picture } : {}) };
    }
  }

  // Every deterministic strategy failed. Last resort: the model reads the
  // visible text (ai-fallback.ts). Null means it didn't run (AI off, no
  // seller, cap spent, call failed) and we fail exactly as before. It runs
  // on a noOwnProduct page too: it is told to ignore recommendations, needs
  // an in-stock product page and a plausible price, and on a real "no
  // longer available" page it reports the listing gone.
  const ai = await aiFallbackExtract(html, finalUrl, opts.sellerId);
  if (ai?.accepted) {
    return {
      price: ai.price,
      currency: ai.currency ?? 'USD',
      // What the model said, if anything: the store decides (cron.ts), and a
      // disagreement is logged there.
      modelCurrency: ai.currency,
      strategy: AI_FALLBACK_SOURCE,
      finalUrl,
      ...readOn,
      title: titleOf(html),
      ...(picture ? { picture } : {}),
    };
  }
  const kind = ai ? failureKindForPageKind(ai.pageKind) : 'no_price';

  if (noOwnProduct) {
    logger.info({ url, trackerUrlId: opts.sellerId }, 'page_has_no_own_product');
    throw new ScrapeError(`This page shows only other products, not this one (${url})`, false, undefined, false, kind);
  }

  if (onAmazonHost) {
    throw new ScrapeError(
      `Amazon page rendered without a recognizable price block (${finalUrl}); page-wide regex fallback skipped to avoid coupon/financing copy false positives`,
      false,
      undefined,
      false,
      kind,
    );
  }
  throw new ScrapeError(`Could not extract price from ${url}`, false, undefined, false, kind);
}
