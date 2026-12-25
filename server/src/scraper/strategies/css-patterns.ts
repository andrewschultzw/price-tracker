import { parsePrice } from '../extractor.js';
import { Ahead, balancedDiv, firstTag, productPriceDiv, spanText, textOfFirst, valueAfter } from './page-scan.js';

// Class and id selectors for the fallback generic match loop below, tried in
// order. Each must be a single `.class` or `#id`: matchSelectorInHtml reads
// nothing else. Amazon has a dedicated direct regex at the top of
// extractFromCssPatterns() because Amazon's split-dollar/cents markup doesn't
// play well with naive class-based extraction.
//
// No store-specific patterns (Best Buy's price view, Walmart's price-wrap,
// Target's data-test, B&H's data-selenium): those classes and attributes
// sit on recommendation cards too, so a store that needs one gets its own
// reader scoped to its buy box, tested against a captured page.
const COMMON_SELECTORS = [
  '.price-current',
  '.product-price',
  '.sale-price',
  '.offer-price',
  // Amazon legacy ids (still used on some pages)
  '#priceblock_ourprice',
  '#priceblock_dealprice',
  // NOTE: '.a-price-whole' was REMOVED from this list because it returns
  // only the dollar portion of a split-price (e.g. "53" for "$53.99"),
  // silently truncating the real price. The direct `a-offscreen` regex
  // in extractFromCssPatterns() covers Amazon correctly.
  // Generic
  '.price-characteristic',
  '.price',
  '#price',
];

/**
 * Amazon.com's marketplace retail seller ID. This is a stable,
 * well-known identifier for Amazon-direct offers (as opposed to
 * third-party sellers in the Marketplace). It appears in hidden form
 * inputs alongside each buying option so we can identify which offer
 * is shipped-and-sold-by-Amazon.
 *
 * Reference: https://www.amazon.com/sp?seller=ATVPDKIKX0DER
 */
const AMAZON_RETAIL_SELLER_ID = 'ATVPDKIKX0DER';

/**
 * Extract the Amazon-direct price from a multi-seller buy box.
 *
 * Amazon product pages with multiple buying options render each option
 * as its own hidden form, each containing:
 *   1. <input name="items[0.base][customerVisiblePrice][displayString]" value="$XX.YY">
 *   2. <input id="merchantID" name="merchantID" value="<seller-id>">
 *
 * The merchantID tells us which seller is behind that specific offer.
 * By pairing every customerVisiblePrice with its nearest following
 * merchantID, we can find the form where merchantID == ATVPDKIKX0DER
 * (Amazon-direct) and return its price — even when Amazon's
 * anonymous-session buy box winner is a cheaper third-party seller.
 *
 * This matches the user's mental model: "I want the Amazon-direct
 * price, not whichever third-party seller Amazon decided to surface
 * today." If no Amazon-direct offer exists on the page, returns null
 * and the caller falls back to other extraction strategies.
 *
 * Discovered 2026-04-09 diagnosing tracker #20 (Husq Chainsaw Case)
 * where Amazon's anonymous buy box winner was Aardvark Trading at
 * $53.99 but Amazon.com's own offer was $72.00 — matching what the
 * user saw in their logged-in browser.
 */
function extractAmazonDirectPrice(html: string): number | null {
  // Find every customerVisiblePrice hidden input. There's one per
  // buy option in the accordion (3 for the Husq Chainsaw page — two
  // duplicates of the third-party offer and one Amazon-direct offer).
  const priceRe = /items\[\d+\.base\]\[customerVisiblePrice\]\[displayString\]"\s*value="([^"]+)"/g;
  const priceMatches = [...html.matchAll(priceRe)];
  if (priceMatches.length === 0) return null;

  const retail = new Ahead(html, new RegExp(AMAZON_RETAIL_SELLER_ID, 'g'));
  for (const pm of priceMatches) {
    const priceIdx = pm.index;
    // Look in the next ~3000 chars for the merchantID input paired with
    // this price. The observed delta on real Amazon markup is ~1250 chars
    // so 3000 gives comfortable margin without risking bleeding into the
    // NEXT form's merchantID.
    const id = retail.from(priceIdx);
    if (!id) return null;
    if (id.index >= priceIdx + 3000) continue;
    const window = html.slice(priceIdx, priceIdx + 3000);
    const merchant = valueAfter(window, /<input/g, /id="merchantID"/g, 0, /value="(?=([^"]+)")/g);
    if (merchant === AMAZON_RETAIL_SELLER_ID) {
      const parsed = parsePrice(pm[1]);
      if (parsed !== null) return parsed;
    }
  }

  return null;
}

/**
 * The attribute of Amazon's authoritative "price to pay" accessibility
 * label. This is the SINGLE most reliable source of the main buy box
 * price on amazon.com and should be tried before anything else.
 *
 * Why this beats `.a-offscreen`: on a product with multiple sellers in
 * the buy box accordion, Amazon renders multiple copies of
 * `apex-pricetopay-value` — one per buy option. The first `.a-offscreen`
 * span on the page frequently belongs to the cheapest third-party seller
 * in the "Other Sellers" tooltip or the first accordion row, NOT the
 * main price Amazon displays in the browser. The
 * `apex-pricetopay-accessibility-label` id is a singleton that Amazon
 * uses explicitly for its screen-reader "the price you pay" label, and
 * it always points at the authoritative main-line price.
 *
 * Example markup:
 *   <span id="apex-pricetopay-accessibility-label" class="aok-offscreen"> $72.00 </span>
 *
 * Discovered 2026-04-09 while diagnosing tracker #20 (Husq Chainsaw
 * Case) scraping $53.99 from the "Other Sellers" tooltip when the
 * actual buy box price was $72.00.
 */
const AMAZON_PRICETOPAY_ACCESSIBILITY = /id=["']apex-pricetopay-accessibility-label["']/i;

/**
 * Fallback: the attribute of Amazon's generic "offscreen" price span. Used when
 * the accessibility label isn't present (older Amazon layouts, search
 * result cards, non-product pages, short-link preview pages). This
 * matches the FIRST `.a-offscreen` span in the provided HTML, which on
 * an Amazon product page SHOULD be the main price. On unavailable or
 * multi-seller accordion pages the first page-wide `.a-offscreen` can
 * be a sponsored-carousel item, so it is looked for in a scoped
 * main-price container when one is detected — see
 * `extractAmazonMainPriceScope` below.
 *
 * Example markup:
 *   <span class="a-offscreen">$53.99</span>
 */
const AMAZON_OFFSCREEN = /class=["']a-offscreen["']/i;

/**
 * Amazon main-price containers' ids, in priority order. These are
 * all `<div>`s (not leaf spans like `#priceblock_ourprice`, which are
 * the price text itself — handled by the generic selector loop). When
 * any of these divs is present we restrict the `.a-offscreen` fallback
 * to the substring between the opener and its matching `</div>` — so
 * sponsored-carousel `.a-offscreen` spans elsewhere on the page don't
 * leak in when the main buy box is missing (the JetKVM regression
 * where `apex_desktop` rendered empty and we were grabbing $35.99 from
 * a sponsored accessory).
 */
const AMAZON_MAIN_PRICE_IDS: RegExp[] = [
  /id=["']corePriceDisplay_desktop_feature_div["']/i,
  /id=["']corePrice_feature_div["']/i,
  /id=["']apex_desktop["']/i,
];

/**
 * Return the HTML of the first Amazon main-price container as a
 * balanced <div>…</div> slice, or null if no known container exists.
 * Callers use this to scope `.a-offscreen` matching so sponsored /
 * related-product carousels outside the container can't contaminate
 * the fallback.
 */
function extractAmazonMainPriceScope(html: string): string | null {
  for (const id of AMAZON_MAIN_PRICE_IDS) {
    const opener = firstTag(html, /<div/gi, id);
    if (opener) {
      const slice = balancedDiv(html, opener);
      if (slice !== null) return slice;
    }
  }
  return null;
}

/**
 * Amazon's `availability_feature_div` is the canonical container for
 * the stock-status message. When the product is unavailable, it
 * contains "Currently unavailable" — return true so the caller can
 * skip extraction and let the pipeline surface a clean "unavailable"
 * error instead of silently scraping a sponsored carousel price.
 *
 * Window is bounded to 5000 chars after the opener to avoid matching
 * "Currently unavailable" text that appears elsewhere on the page
 * (used listings, third-party-only offers, etc.).
 */
export function isAmazonCurrentlyUnavailable(html: string): boolean {
  const opener = firstTag(html, /<div/gi, /id=["']availability_feature_div["']/i);
  if (!opener) return false;
  const scope = html.slice(opener.index, opener.index + 5000);
  return /Currently unavailable/i.test(scope);
}

/** Amazon's buy box: the Amazon-direct offer, else the "price to pay" label. */
function extractAmazonBuyBoxPrice(html: string): number | null {
  // Prefer the Amazon-direct offer when multiple sellers compete for the
  // buy box. Matches the user's mental model that "the price on Amazon"
  // means Amazon's own price, not whichever third-party seller happened
  // to win the anonymous-session buy box algorithm.
  const amazonDirect = extractAmazonDirectPrice(html);
  if (amazonDirect !== null) return amazonDirect;

  // Next, the authoritative "price to pay" accessibility label. This is
  // Amazon's singleton screen-reader marker for the current buy box
  // winner — used when there's no Amazon-direct offer on the page (e.g.,
  // the product is only sold by third parties).
  const priceToPay = spanText(html, AMAZON_PRICETOPAY_ACCESSIBILITY);
  return priceToPay === null ? null : parsePrice(priceToPay);
}

/**
 * Only Amazon's readers of its own price block: the buy box (the
 * Amazon-direct offer, the "price to pay" label) and the `.a-offscreen`
 * inside its main-price container, all single-instance ids. For an Amazon
 * page whose JSON-LD lists only other products (jsonLdHasOnlyOtherProducts):
 * these can't land on a recommendation card, unlike the generic selectors,
 * other stores' class patterns (a card can carry the same class) and
 * Amazon's page-wide `.a-offscreen` fallback, which extractFromCssPatterns
 * also tries. The caller runs it on Amazon hosts only.
 */
export function extractFromAmazonPriceBlock(html: string): number | null {
  const buyBox = extractAmazonBuyBoxPrice(html);
  if (buyBox !== null) return buyBox;
  const amazonScope = extractAmazonMainPriceScope(html);
  const text = amazonScope && spanText(amazonScope, AMAZON_OFFSCREEN);
  return text ? parsePrice(text) : null;
}

export function extractFromCssPatterns(html: string): number | null {
  const buyBox = extractAmazonBuyBoxPrice(html);
  if (buyBox !== null) return buyBox;

  // Amazon fallback: the generic offscreen span. When a known
  // main-price container is on the page, restrict matching to it —
  // otherwise we'd grab a sponsored-carousel `.a-offscreen` on
  // unavailable-product pages (the JetKVM regression). When no known
  // container is on the page we fall back to the page-wide first
  // match, which is the correct main price on older layouts and
  // non-product pages.
  const amazonScope = extractAmazonMainPriceScope(html);
  const amazonHaystack = amazonScope ?? html;
  const amazonText = spanText(amazonHaystack, AMAZON_OFFSCREEN);
  if (amazonText !== null) {
    const parsed = parsePrice(amazonText);
    if (parsed !== null) return parsed;
  } else if (amazonScope !== null) {
    // A main-price container exists but has no `.a-offscreen` inside.
    // That's the signal the product has no buy box price (unavailable,
    // deprecated listing, etc). Do NOT fall through to the generic
    // selectors below — they'd pick up a sponsored-carousel price
    // elsewhere on the page. Let the pipeline try the next strategy.
    return null;
  }

  // Look for data-price attributes next (usually the cleanest non-Amazon source)
  const dataPriceRegex = /data-price=["']([^"']+)["']/gi;
  const match = dataPriceRegex.exec(html);
  if (match) {
    const parsed = parseFloat(match[1]);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }

  // Newegg: when the main product-price container is present, scope
  // generic selector matching to it. Newegg pages render many other
  // `.price-current` carousels (recommended items, sponsored displays)
  // that would otherwise poison the page-wide match.
  const neweggScope = productPriceDiv(html);
  const selectorHaystack = neweggScope ?? html;
  for (const selector of COMMON_SELECTORS) {
    const price = matchSelectorInHtml(selectorHaystack, selector);
    if (price !== null) return price;
  }

  return null;
}

/** A single `.class` (a whole word of the class list) or `#id` only: COMMON_SELECTORS holds nothing else. */
function matchSelectorInHtml(html: string, selector: string): number | null {
  const text = textOfFirst(html, selector.startsWith('#') ? 'id' : 'class', selector.slice(1));
  return text === null ? null : parsePrice(text);
}
