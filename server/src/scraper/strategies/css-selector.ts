import { chromium } from 'playwright';
import { closeContextSafely, createContext } from '../browser.js';
import { PUBLIC_ONLY, type EgressPolicy } from '../../net/egress.js';
import { parsePrice } from '../extractor.js';
import { extractProductTitle } from './product-title.js';
import { logger } from '../../logger.js';
import {
  acquireShopifySlot,
  isShopifyUrl,
  noteShopifyPageResponse,
  ShopifyThrottledError,
} from '../shopify-pool.js';

/**
 * Extract price using a user-provided CSS selector.
 * This re-fetches the page with Playwright to use real DOM querying.
 * The product title comes from the same page (null when it has none, or
 * the read fails: a title never costs the price).
 */
export async function extractWithCssSelector(
  url: string,
  selector: string,
  policy: EgressPolicy = PUBLIC_ONLY,
): Promise<{ price: number; title: string | null } | null> {
  // A page load like any other: known Shopify stores wait their turn in the
  // shared pool and aren't loaded while it backs off (throws).
  if (isShopifyUrl(url)) await acquireShopifySlot();
  const context = await createContext(policy);
  try {
    const page = await context.newPage();

    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (['image', 'media', 'font'].includes(type)) {
        return route.abort();
      }
      return route.continue();
    });

    // TODO(debt): no page-wide timeout here, unlike loadPage in browser.ts; a
    // page that wedges after domcontentloaded can hang page.$ or content().
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (response) noteShopifyPageResponse(url, response.status(), response.headers());
    await page.waitForTimeout(2000);

    const element = await page.$(selector);
    if (!element) return null;

    const text = await element.textContent();
    if (!text) return null;

    const price = parsePrice(text);
    if (price === null) return null;

    // The title must come from the page the price came from: if the page
    // navigated by itself since (script or meta refresh), leave it out.
    const pricedAt = page.url();
    let title: string | null = null;
    try {
      const html = await page.content();
      if (page.url() === pricedAt) title = extractProductTitle(html);
      else logger.info({ url }, 'CSS selector page moved after the price was read; title left out');
    } catch (err) {
      logger.warn({ err, url }, 'CSS selector page title read failed');
    }
    return { price, title };
  } catch (err) {
    if (err instanceof ShopifyThrottledError) throw err; // deferral, not a selector miss
    // A refused address shows up here as a failed load. Not judged here: by
    // domcontentloaded a refused script could be the refusal on record. The
    // page load that follows (browser.ts) tells the page's own refusal apart.
    logger.error({ err, url, selector }, 'CSS selector extraction failed');
    return null;
  } finally {
    await closeContextSafely(context);
  }
}
