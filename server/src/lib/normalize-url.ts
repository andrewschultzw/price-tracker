import { canonicalDomain } from './domains.js';
import { extractAmazonAsin, isAmazonStorefrontUrl } from './affiliate.js';

/**
 * Tracking / affiliate query parameters to strip during normalization, on
 * every host. Extend this list if new retailer tracking noise is observed —
 * never remove an entry without verifying it doesn't disambiguate a product.
 * The Amazon share-sheet ones are here too: Amazon links without an ASIN in
 * the path keep their query string, and these must never reach a public
 * page (colid/coliid name a private list, linkId/linkCode an affiliate).
 */
const TRACKING_PARAMS = new Set([
  'tag', 'ref', 'ref_', '_encoding', 'psc', 'srsltid',
  'cm_sp', 'cm_cat', 'cm_ite', 'cm_lm', 'cm_pla', 'cm_re',
  '_gl',
  'social_share', 'linkcode', 'linkid', 'ascsubtag', 'creative', 'creativeasin',
  'colid', 'coliid', 'crid', 'dib', 'dib_tag', 'content-id', 'ref_src',
]);

/**
 * Further params stripped on Amazon hosts only: search context that is
 * noise there but could identify a product on some other retailer.
 */
const AMAZON_EXTRA_PARAMS = new Set([
  'th', 'qid', 'sr', 'keywords', 'sprefix', 'refinements', 'rnid', 'smid', 'spia', 'sp_csd', 'sbo',
]);

function isTrackingParam(key: string, amazon: boolean): boolean {
  const k = key.toLowerCase();
  if (TRACKING_PARAMS.has(k)) return true;
  if (k.startsWith('utm_')) return true;
  if (k.startsWith('pd_rd_') || k.startsWith('pf_rd_')) return true;
  // Known Google Analytics cookie names only. A broader `_ga*` prefix
  // would match benign product params like `_gaffe`.
  if (k === '_ga' || k === '_gat' || k === '_gid') return true;
  if (amazon && AMAZON_EXTRA_PARAMS.has(k)) return true;
  return false;
}

/** Hosts that are the US Amazon store (the one the scraper prices). */
const AMAZON_US_HOSTS = new Set([
  'amazon.com', 'www.amazon.com', 'smile.amazon.com', 'm.amazon.com', 'amzn.com', 'www.amzn.com',
]);

/**
 * Reduce an Amazon product link to its canonical form, keyed on the ASIN:
 * `https://www.amazon.com/dp/<ASIN>`. Handles /dp/, /gp/product/,
 * /gp/aw/d/, /exec/obidos/ASIN/, slugged /<Title>/dp/<ASIN>/ paths and
 * smile./m. hosts, and drops every query parameter (share and tracking
 * noise: linkCode, linkId, colid, coliid, ref, tag, th, psc, ...).
 *
 * Regional storefronts (amazon.co.uk, amazon.de, ...) keep their own host
 * (`https://www.amazon.co.uk/dp/<ASIN>`): moving them to .com would change
 * which store, price and currency the scraper reads.
 *
 * Returns null for non-Amazon URLs, for Amazon URLs with no ASIN in the
 * path, and for amzn.to / a.co short links, which only a fetch can
 * resolve; the scheduler re-keys those from the page's final URL after the
 * first scrape.
 */
export function normalizeAmazonUrl(url: string): string | null {
  const host = safeHost(url).toLowerCase();
  const us = AMAZON_US_HOSTS.has(host);
  if (!us && !isAmazonStorefrontUrl(url)) return null;
  const asin = extractAmazonAsin(url);
  if (!asin) return null;
  if (us) return `https://www.amazon.com/dp/${asin}`;
  // A regional storefront keeps its store: www.amazon.co.uk, not .com.
  // Other subdomains (music.amazon.com, ...) aren't product stores.
  const bare = host.replace(/^(?:www|smile|m)\./, '');
  if (!/^amazon\.[a-z.]+$/.test(bare) || bare === 'amazon.com') return null;
  return `https://www.${bare}/dp/${asin}`;
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * The URL to store for a seller: Amazon product links in their canonical
 * ASIN form, everything else unchanged.
 */
export function canonicalSellerUrl(url: string): string {
  return normalizeAmazonUrl(url) ?? url;
}

/**
 * Produce a canonical key for a tracker URL so two users adding the
 * "same product" via different URL variants land on the same string.
 * Pure; deterministic; returns null on malformed input so callers can
 * store null and skip overlap matching safely.
 *
 * Amazon product links key on the ASIN alone (`amazon.com/dp/<asin>`), so
 * every link form, slug and share parameter set for one product collapses
 * to one key. Everything else: parse → canonical domain → lowercase path →
 * drop tracking params → sort remaining params → strip trailing slash and
 * fragment.
 *
 * Short-link resolution (a.co → amazon.com/dp/...) happens at scrape
 * time in the scheduler, not here. This helper operates on whatever
 * URL it's given.
 */
export function normalizeTrackerUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!parsed.hostname) return null;

  const domain = canonicalDomain(url);
  if (!domain) return null;

  const amazon = domain === 'amazon.com';
  if (amazon) {
    const asin = extractAmazonAsin(url);
    if (asin) return `amazon.com/dp/${asin.toLowerCase()}`;
  }

  let path = parsed.pathname.toLowerCase();
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);

  const kept: [string, string][] = [];
  parsed.searchParams.forEach((value, key) => {
    if (!isTrackingParam(key, amazon)) kept.push([key, value]);
  });
  kept.sort(([a], [b]) => a.localeCompare(b));

  const query = kept.length > 0
    ? '?' + kept.map(([k, v]) => `${k}=${v}`).join('&')
    : '';

  return `${domain}${path}${query}`;
}

/**
 * A stored normalized key, cleaned for showing on a public page. Keys
 * written before the ASIN keying (migration v24) could still carry share
 * parameters such as an Amazon list id; re-normalizing strips them. Keys
 * are `domain/path?query`, so prefixing a scheme makes them parseable.
 */
export function publicProductKey(key: string): string {
  return normalizeTrackerUrl(`https://${key}`) ?? key;
}
