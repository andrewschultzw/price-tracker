import { canonicalDomain } from './domains.js';

// Mirrors server/src/lib/normalize-url.ts (normalizeTrackerUrl) and the
// ASIN patterns in server/src/lib/affiliate.ts. The badge and duplicate
// check compare this key to the server's normalized_url, so the two must
// agree. normalize-url.keys.parity.test.ts runs both over one URL list and
// fails on any difference.

/**
 * Tracking / affiliate query parameters to strip during normalization, on
 * every host (exact, case-sensitive match). Extend this list if new
 * retailer tracking noise is observed — never remove an entry without
 * verifying it doesn't disambiguate a product.
 */
const TRACKING_PARAMS = new Set([
  'tag', 'ref', 'ref_', '_encoding', 'psc', 'srsltid',
  'cm_sp', 'cm_cat', 'cm_ite', 'cm_lm', 'cm_pla', 'cm_re',
  '_gl',
]);

/*
 * Click ids, affiliate-network ids and email-subscriber ids, stripped from
 * keys on every host (exact, case-sensitive). They name a person, a
 * campaign or an affiliate, never a product, and a key is published on its
 * product's public page: an eBay Partner Network `campid` or a Mailchimp
 * `mc_eid` there would credit the owner's affiliate account or identify
 * them. Generic names a store might use for a product (`id`, `sid`,
 * `clickid`, `campaign`) are deliberately not here, and eBay's own are on
 * eBay only. Three lists, because a shared wishlist link drops the click
 * and subscriber ids but keeps the owner's affiliate ids.
 */

/** Ad-click ids: Google, Meta, Microsoft, TikTok, X, LinkedIn, Yandex, Instagram, Pinterest, Reddit, Snap, Adobe, Taboola, Outbrain, Branch. */
const AD_CLICK_PARAMS = new Set([
  'gclid', 'gclsrc', 'gbraid', 'wbraid', 'dclid', 'gad_source', 'fbclid', 'mibextid', 'msclkid', 'ttclid',
  'twclid', 'li_fat_id', 'yclid', 'igshid', 'epik', 'rdt_cid', 'ScCid', 'ef_id', 's_kwcid', 'tblci',
  'dicbo', '_branch_match_id',
]);

/** Affiliate-network ids: Impact, CJ, Awin, Rakuten, ShareASale, Partnerize, AvantLink, Skimlinks, Walmart's affiliate program, Refersion. */
const AFFILIATE_PARAMS = new Set([
  'irclickid', 'irgwc', 'cjevent', 'cjdata', 'awc', 'ranMID', 'ranEAID', 'ranSiteID', 'sscid',
  'clickref', 'avad', 'xcust', 'wmlspartner', 'rfsn',
]);

/** Email and marketing-automation subscriber ids: Mailchimp, Klaviyo, HubSpot, Marketo, Omeda, Vero, MailerLite, Kit, Bronto, Omnisend. */
const SUBSCRIBER_PARAMS = new Set([
  'mc_eid', 'mc_cid', '_kx', '_hsenc', '_hsmi', 'mkt_tok', 'oly_enc_id', 'oly_anon_id', 'vero_id',
  'ml_subscriber', 'ml_subscriber_hash', 'ck_subscriber_id', '_bta_tid', '_bta_c', 'omnisendContactID',
]);

/**
 * eBay Partner Network ids, stripped on eBay hosts only (exact): the
 * owner's campaign and custom ids. On another store `toolid` or
 * `customid` could name a product.
 */
const EBAY_PARAMS = new Set(['campid', 'mkcid', 'mkrid', 'mkevt', 'toolid', 'customid']);

/**
 * eBay's stores (ebay.com, ebay.co.uk, ...), short-link hosts and their
 * subdomains. Trailing dots (`www.ebay.com.`, which the URL parser
 * keeps) are ignored, so they can't slip the owner's ids past this check.
 */
function isEbayHost(hostname: string): boolean {
  return /(?:^|\.)ebay\.(?:com|co\.uk|ca|de|fr|it|es|com\.au|com\.mx|at|ch|ie|nl|be|pl|ph|com\.sg|com\.my|com\.hk|com\.tw|com\.br|co\.jp|in|to|us)$/i
    .test(hostname.replace(/\.+$/, ''));
}

/**
 * Params stripped on Amazon storefront hosts only, compared lower-cased
 * (share-sheet list and affiliate ids, then search context). Never
 * stripped elsewhere: on another store `colid` could be a colour id.
 */
const AMAZON_PARAMS = new Set([
  'social_share', 'linkcode', 'linkid', 'ascsubtag', 'creative', 'creativeasin',
  'colid', 'coliid', 'crid', 'dib', 'dib_tag', 'content-id', 'ref_src',
  'th', 'qid', 'sr', 'keywords', 'sprefix', 'refinements', 'rnid', 'smid', 'spia', 'sp_csd', 'sbo',
]);

/** Same list as AMAZON_HOST_SUFFIXES in server/src/lib/affiliate.ts. */
const AMAZON_HOST_SUFFIXES: readonly string[] = [
  'amazon.com', 'amazon.co.uk', 'amazon.ca', 'amazon.de', 'amazon.fr', 'amazon.it', 'amazon.es',
  'amazon.co.jp', 'amazon.com.au', 'amazon.in', 'amazon.com.mx', 'amazon.com.br', 'amazon.nl',
  'amazon.se', 'amazon.pl',
];

/** The Amazon store a host is on (its bare domain, e.g. amazon.co.uk), or null. Mirrors amazonStorefront. */
function amazonStorefrontHost(hostname: string): string | null {
  const host = hostname.toLowerCase();
  return AMAZON_HOST_SUFFIXES.find(s => host === s || host.endsWith('.' + s)) ?? null;
}

/**
 * Regional stores: canonicalDomain groups them under their brand's US
 * domain, but each is its own store, so a key keeps their own domain.
 * Same list as REGIONAL_STORES in server/src/lib/normalize-url.ts.
 */
const REGIONAL_STORES = [
  'amazon.ca', 'amazon.co.uk', 'amazon.de', 'amazon.fr', 'amazon.it', 'amazon.es', 'amazon.co.jp',
  'amazon.com.mx', 'amazon.com.au',
  'ebay.co.uk', 'ebay.ca', 'ebay.de',
  'newegg.ca', 'bestbuy.ca', 'walmart.ca', 'costco.ca', 'homedepot.ca', 'lowes.ca',
];

/** The regional store a host is on (subdomains included, trailing dots ignored), or null. */
function regionalStoreHost(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  return REGIONAL_STORES.find(store => host === store || host.endsWith('.' + store)) ?? null;
}

function isTrackingParam(key: string, amazon: boolean, ebay: boolean): boolean {
  if (TRACKING_PARAMS.has(key) || AD_CLICK_PARAMS.has(key) || AFFILIATE_PARAMS.has(key) || SUBSCRIBER_PARAMS.has(key)) return true;
  if (ebay && EBAY_PARAMS.has(key)) return true;
  if (key.startsWith('utm_')) return true;
  // Known Google Analytics cookie names only. A broader `_ga*` prefix
  // would match benign product params like `_gaffe`.
  if (key === '_ga' || key === '_gat' || key === '_gid') return true;
  if (amazon) {
    const k = key.toLowerCase();
    if (AMAZON_PARAMS.has(k) || k.startsWith('pd_rd_') || k.startsWith('pf_rd_')) return true;
  }
  return false;
}

const AMAZON_ASIN_PATH_RE =
  /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/asin|product-reviews)\/([A-Z0-9]{10})(?:[/?#]|$)/i;
const AMAZON_TITLE_DP_RE = /\/[^/]+\/dp\/([A-Z0-9]{10})(?:[/?#]|$)/i;

/**
 * Produce a canonical key for a tracker URL so two users adding the
 * "same product" via different URL variants land on the same string.
 * Pure; deterministic; returns null on malformed input so callers can
 * store null and skip overlap matching safely.
 *
 * Amazon product links key on their store and the ASIN alone
 * (`amazon.com/dp/<asin>`, `amazon.co.uk/dp/<asin>`). Everything else:
 * parse → canonical domain (a regional store's own) → lowercase path →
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

  const brand = canonicalDomain(url);
  if (!brand) return null;
  const domain = regionalStoreHost(parsed.hostname) ?? brand;

  const storefront = amazonStorefrontHost(parsed.hostname);
  const amazon = brand === 'amazon.com' || storefront !== null;
  const ebay = isEbayHost(parsed.hostname);
  const asinStore = storefront ?? (brand === 'amazon.com' ? brand : null);
  if (asinStore) {
    const m = parsed.pathname.match(AMAZON_ASIN_PATH_RE) ?? parsed.pathname.match(AMAZON_TITLE_DP_RE);
    if (m) return `${asinStore}/dp/${m[1].toLowerCase()}`;
  }

  let path = parsed.pathname.toLowerCase();
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);

  const kept: [string, string][] = [];
  parsed.searchParams.forEach((value, key) => {
    if (!isTrackingParam(key, amazon, ebay)) kept.push([key, value]);
  });
  kept.sort(([a], [b]) => a.localeCompare(b));

  const query = kept.length > 0
    ? '?' + kept.map(([k, v]) => `${k}=${v}`).join('&')
    : '';

  return `${domain}${path}${query}`;
}
