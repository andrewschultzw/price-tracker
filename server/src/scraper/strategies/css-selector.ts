import { chromium, type BrowserContext } from 'playwright';
import {
  closeContextSafely,
  createContext,
  isBotCheckPage,
  MAX_PAGE_LENGTH,
  PAGE_DEFAULT_TIMEOUT_MS,
  recycleBrowser,
  SCRAPE_HARD_TIMEOUT_MS,
  type SeenAt,
  TimeoutError,
  withTimeout,
} from '../browser.js';
import { normalizeTrackerUrl } from '../../lib/normalize-url.js';
import { PUBLIC_ONLY, type EgressPolicy } from '../../net/egress.js';
import { parsePrice } from '../extractor.js';
import { ScrapeError } from '../retry.js';
import { extractProductPicture, type PagePicture } from './product-picture.js';
import { extractProductMarkupTitle } from './product-title.js';
import { logger } from '../../logger.js';
import {
  acquireShopifySlot,
  isShopifyUrl,
  noteShopifyPageResponse,
  ShopifyThrottledError,
} from '../shopify-pool.js';

export interface SelectorReading {
  price: number;
  title: string | null;
  readOnUrl: string | null;
  /** Under the title's conditions, and only from the product's own data. */
  picture?: PagePicture;
}

/**
 * Extract price using a user-provided CSS selector.
 * This re-fetches the page with Playwright to use real DOM querying.
 * The product title comes from the same page, and only from the requested
 * product's own page: null after an error answer, a bot check, a redirect to
 * another page, a navigation after the load, or a failed read. Only product
 * markup counts (Amazon's title element, a JSON-LD Product name), never
 * og:title or <title>: a selector can match a price on a "no longer
 * available" page that still answers 200, whose headings name the error. A first title names the public
 * page for good (db/tracker-title.ts), so when in doubt, none. A title never
 * costs the price.
 *
 * readOnUrl is the page the price was read on: where the load landed, after
 * any redirect. Null when that can't be said for sure (an error answer, no
 * answer, or a navigation while the price was read), and then no public
 * page counts the price.
 */
export async function extractWithCssSelector(
  url: string,
  selector: string,
  policy: EgressPolicy = PUBLIC_ONLY,
  seenAt?: SeenAt,
): Promise<SelectorReading | null> {
  // A page load like any other: known Shopify stores wait their turn in the
  // shared pool and aren't loaded while it backs off (throws).
  if (isShopifyUrl(url)) await acquireShopifySlot();
  const context = await createContext(policy);
  let hardTimedOut = false;
  // Set once the read has been given up on (its hard limit): what it does
  // after that is no longer this check's.
  const read = { over: false };
  try {
    // The whole read is bounded, as fetchPageContent's is: a page that wedges
    // after domcontentloaded could otherwise hang page.$, textContent() or
    // content(), and with them the check (the scheduler sets no limit).
    const deadline = Date.now() + SCRAPE_HARD_TIMEOUT_MS;
    return await withTimeout(readWithSelector(context, url, selector, deadline, read, seenAt), SCRAPE_HARD_TIMEOUT_MS, 'CSS selector page read');
  } catch (err) {
    if (err instanceof ShopifyThrottledError) throw err; // deferral, not a selector miss
    if (err instanceof ScrapeError && err.kind === 'left_shop') throw err; // nor is a page at another shop
    if (err instanceof TimeoutError) {
      hardTimedOut = true;
      read.over = true;
      // A miss like any other: the page pipeline that follows gets its turn.
      logger.error({ url, selector, timeoutMs: SCRAPE_HARD_TIMEOUT_MS }, 'CSS selector page read timed out; recycling the browser');
      return null;
    }
    // A refused address shows up here as a failed load. Not judged here: by
    // domcontentloaded a refused script could be the refusal on record. The
    // page load that follows (browser.ts) tells the page's own refusal apart.
    logger.error({ err, url, selector }, 'CSS selector extraction failed');
    return null;
  } finally {
    await closeContextSafely(context);
    // The page or Chromium may be wedged: don't reuse it.
    if (hardTimedOut) await recycleBrowser(context);
  }
}

/** How long before the hard limit a title read must have ended. */
const TITLE_DEADLINE_MARGIN_MS = 1_000;

async function readWithSelector(
  context: BrowserContext,
  url: string,
  selector: string,
  // When the caller's hard limit ends: the title read must end before it.
  deadline: number,
  // Over once the caller has given up on this read (its hard limit).
  read: { over: boolean },
  seenAt: SeenAt | undefined,
): Promise<SelectorReading | null> {
  const page = await context.newPage();

  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'media', 'font'].includes(type)) {
      return route.abort();
    }
    return route.continue();
  });

  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  seenAt?.(response?.url() ?? url);
  if (response) noteShopifyPageResponse(url, response.status(), response.headers());
  await page.waitForTimeout(2000);
  // Where the load landed, read before the selector runs, so a navigation
  // at any later point shows up as a change.
  const loadedAt = page.url();
  seenAt?.(loadedAt);

  const element = await page.$(selector);
  if (!element) return null;

  const text = await element.textContent();
  seenAt?.(page.url());
  if (!text) return null;

  const price = parsePrice(text);
  if (price === null) return null;
  const answered = !!response && response.status() < 400;
  const readOnUrl = answered && page.url() === loadedAt ? loadedAt : null;

  let title: string | null = null;
  let picture: PagePicture | null = null;
  if (!response || response.status() >= 400) {
    logger.info({ url, status: response?.status() ?? null }, 'CSS selector page answered with an error; title left out');
  } else if (!sameProductPage(url, loadedAt)) {
    // A redirect (discontinued product to a category, a region or login
    // page): its title isn't this product's. Short links land here too.
    logger.info({ url }, 'CSS selector page loaded another address; title left out');
  } else if (deadline - Date.now() - TITLE_DEADLINE_MARGIN_MS <= 0) {
    logger.info({ url }, 'CSS selector page read took too long to read a title; title left out');
  } else {
    try {
      // Its own limit, ending before the caller's: a title never costs the
      // price.
      const titleLimitMs = Math.min(PAGE_DEFAULT_TIMEOUT_MS, deadline - Date.now() - TITLE_DEADLINE_MARGIN_MS);
      const html = await withTimeout(page.content(), titleLimitMs, 'CSS selector page title read');
      if (page.url() !== loadedAt) {
        logger.info({ url }, 'CSS selector page moved after it loaded; title left out');
      } else if (html.length > MAX_PAGE_LENGTH) {
        logger.info({ url, length: html.length }, 'CSS selector page is too long to read; title left out');
      } else if (isBotCheckPage(html, loadedAt)) {
        logger.info({ url }, 'CSS selector page is a bot check; title left out');
      } else {
        title = extractProductMarkupTitle(html);
        picture = extractProductPicture(html, loadedAt, false);
      }
    } catch (err) {
      // After the hard limit, the read's end is already logged (as a
      // timeout), and its page closed under it: no second report.
      if (!read.over) logger.warn({ err, url }, 'CSS selector page title read failed');
    }
  }
  return { price, title, readOnUrl, ...(picture ? { picture } : {}) };
}

/** The loaded address is the requested product's page (same tracker key). */
function sameProductPage(requested: string, loaded: string): boolean {
  const key = normalizeTrackerUrl(requested);
  return key !== null && key === normalizeTrackerUrl(loaded);
}
