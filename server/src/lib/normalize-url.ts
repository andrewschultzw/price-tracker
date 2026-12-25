import { canonicalDomain } from './domains.js';
import { amazonStorefront, extractAmazonAsin, isAmazonStorefrontUrl } from './affiliate.js';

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
 * Params stripped on Amazon storefront hosts only (compared lower-cased:
 * Amazon writes linkId, linkCode). The share-sheet ones matter most: Amazon
 * links without an ASIN in the path keep their query string, and these must
 * never reach a public page (colid/coliid name a private list,
 * linkId/linkCode an affiliate). The rest is search context. None of them
 * is stripped elsewhere: on another store `colid` could be a colour id.
 */
const AMAZON_PARAMS = new Set([
  'social_share', 'linkcode', 'linkid', 'ascsubtag', 'creative', 'creativeasin',
  'colid', 'coliid', 'crid', 'dib', 'dib_tag', 'content-id', 'ref_src',
  'th', 'qid', 'sr', 'keywords', 'sprefix', 'refinements', 'rnid', 'smid', 'spia', 'sp_csd', 'sbo',
]);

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

/**
 * Store short-link hosts: a link on one names a product only once a fetch
 * follows it. amzn.eu (a European Amazon store's links) has no domain alias,
 * so its key keeps its own host (amzn.eu/d/x): aliased to amazon.com it would
 * share a key with a.co/d/x, another link's code.
 */
const SHORT_LINK_HOSTS = new Set(['a.co', 'amzn.to', 'amzn.eu']);

/**
 * True for a store short link (a.co, amzn.to, amzn.eu). Its key
 * (normalizeTrackerUrl) can keep the store's domain, not the short host
 * (a.co/d/x keys as amazon.com/d/x), so test the URL, not the key.
 */
export function isShortLinkUrl(url: string): boolean {
  return SHORT_LINK_HOSTS.has(safeHost(url).toLowerCase().replace(/^www\./, ''));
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
 * Regional stores: canonicalDomain (lib/domains.ts) groups them under their
 * brand's US domain, but each is its own store, with its own prices and
 * currency, so a key keeps their own domain. Hosts that are the same store
 * as their alias (smile.amazon.com, amzn.com, bh.com, aliexpress.us,
 * newegg.io) or a short link to it (a.co, amzn.to, ebay.to, etsy.me) are
 * not here: they still key under the brand. Amazon stores outside the
 * alias table (amazon.in, amazon.nl, ...) already keep their own domain.
 * Each one's currency is in STORE_CURRENCIES (lib/currency.ts, and the
 * client's copy in client/src/lib/money.ts; store-currencies.test.ts checks).
 */
export const REGIONAL_STORES = [
  'amazon.ca', 'amazon.co.uk', 'amazon.de', 'amazon.fr', 'amazon.it', 'amazon.es', 'amazon.co.jp',
  'amazon.com.mx', 'amazon.com.au',
  'ebay.co.uk', 'ebay.ca', 'ebay.de',
  'newegg.ca', 'bestbuy.ca', 'walmart.ca', 'costco.ca', 'homedepot.ca', 'lowes.ca',
];

/** The regional store a URL is on (its bare domain, subdomains included), or null. */
export function regionalStore(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
  return REGIONAL_STORES.find(store => host === store || host.endsWith('.' + store)) ?? null;
}

/**
 * Produce a canonical key for a tracker URL so two users adding the
 * "same product" via different URL variants land on the same string.
 * Pure; deterministic; returns null on malformed input so callers can
 * store null and skip overlap matching safely.
 *
 * Amazon product links key on their store and the ASIN alone
 * (`amazon.com/dp/<asin>`, `amazon.co.uk/dp/<asin>`), so every link form,
 * slug and share parameter set for one product in one store collapses to
 * one key. Everything else: parse → canonical domain (a regional store's
 * own) → lowercase path → drop tracking params → sort remaining params →
 * strip trailing slash and fragment.
 *
 * Short-link resolution (a.co → amazon.com/dp/...) happens at scrape
 * time in the scheduler, not here. This helper operates on whatever
 * URL it's given.
 */
export function normalizeTrackerUrl(url: string): string | null {
  return trackerKey(url, true);
}

/**
 * The key before regional stores were keyed apart: a regional store under
 * its brand's US domain, and the ASIN key for the stores aliased to
 * amazon.com only. For the start-up pass that re-keys their rows
 * (rekeyRegionalStores, db/migrations.ts) only; nothing writes it.
 */
export function legacyTrackerKey(url: string): string | null {
  return trackerKey(url, false);
}

function trackerKey(url: string, regional: boolean): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!parsed.hostname) return null;

  const brand = canonicalDomain(url);
  if (!brand) return null;
  const domain = (regional ? regionalStore(url) : null) ?? brand;

  // Any Amazon storefront (amazon.in, amazon.nl, ... too, which aren't in
  // the domain alias table) gets the Amazon params stripped.
  const amazon = brand === 'amazon.com' || isAmazonStorefrontUrl(url);
  const ebay = isEbayHost(parsed.hostname);
  const asinStore = regional ? (amazonStorefront(url) ?? (brand === 'amazon.com' ? brand : null))
    : (brand === 'amazon.com' ? brand : null);
  if (asinStore) {
    const asin = extractAmazonAsin(url);
    if (asin) return `${asinStore}/dp/${asin.toLowerCase()}`;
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

/**
 * A stored normalized key, cleaned for showing on a public page. Keys
 * written before the ASIN keying (migration v24) could still carry share
 * parameters such as an Amazon list id; re-normalizing strips them. Keys
 * are `domain/path?query`, so prefixing a scheme makes them parseable.
 */
export function publicProductKey(key: string): string {
  return normalizeTrackerUrl(`https://${key}`) ?? key;
}

/**
 * A link a public page can show for its product. The key can't serve: it is
 * lowercased, and store paths can be case-sensitive. So it's the tracker's
 * own URL, cleaned like the key (tracking and share parameters and the
 * fragment dropped) but with its case kept.
 *
 * The link is published only when it normalizes back to the page's key, so
 * it never says more than the key already does. A tracker URL can be the
 * owner's own: a short link, an email click link with a per-recipient token,
 * an affiliate redirect. After the first scrape the scheduler re-keys the
 * tracker to the final URL but keeps the URL the user typed, so that URL no
 * longer matches the key and gives null.
 *
 * Amazon is stricter: only ever a canonical /dp/<ASIN> product link. Its
 * other URLs can be private (a wishlist or registry path), so an Amazon URL
 * with no ASIN gives null rather than a cleaned copy. An Amazon key gives
 * its store's product link with no tracker URL. Null is shown as text, not
 * a link.
 */
export function publicProductUrl(trackerUrl: string | null, key: string): string | null {
  const amazonKey = /^(amazon\.[a-z.]+)\/dp\/([a-z0-9]{10})$/i.exec(key);
  if (amazonKey) {
    const link = `https://www.${amazonKey[1].toLowerCase()}/dp/${amazonKey[2].toUpperCase()}`;
    if (amazonStorefront(link) === amazonKey[1].toLowerCase()) return link;
  }
  const cleaned = trackerUrl ? cleanPublicUrl(trackerUrl) : null;
  if (!cleaned) return null;
  return normalizeTrackerUrl(cleaned) === publicProductKey(key) ? cleaned : null;
}

/** Amazon stores, regional storefronts and its short-link hosts. */
export function isAmazonFamilyHost(host: string): boolean {
  return /(?:^|\.)(?:amazon\.[a-z.]+|amzn\.[a-z.]+|a\.co)$/i.test(host);
}

function cleanPublicUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (isAmazonFamilyHost(parsed.hostname) || isAmazonStorefrontUrl(url)) {
    return normalizeAmazonUrl(url);
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (isTrackingParam(key, false, isEbayHost(parsed.hostname))) parsed.searchParams.delete(key);
  }
  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

/**
 * Also personal on a shared link, though keys drop them through
 * TRACKING_PARAMS: Google's cross-site linker (`_gl`, which carries the
 * owner's analytics client id and an encoded ad-click id), Google
 * Shopping's click id (`srsltid`) and the analytics client-id cookies.
 */
const SHARED_LINK_CLICK_PARAMS = new Set(['_gl', 'srsltid', '_ga', '_gid', '_gat']);

/**
 * A link the owner shares with others (their wishlist's gift links): the
 * ad-click and email-subscriber ids are dropped, since they identify the
 * owner's own clicks and inbox. Everything else stays, including
 * affiliate-network ids: the owner put those there so that a gift bought
 * through their share link credits them.
 *
 * It works on the URL parser's own form of the link (`href`), the same form
 * a browser opens: the parser deletes tabs and newlines, so a key written
 * `g<TAB>clid` is `gclid` by then. The query is edited piece by piece, so
 * the rest (encoding, order, repeats, the fragment) is kept as the parser
 * wrote it. A link with nothing to drop is returned exactly as given. Not
 * a URL, or not http(s): returned as is.
 */
export function stripPersonalIds(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return url;
  const { href, search } = parsed;
  if (search === '') return url;
  const pieces = search.slice(1).split('&');
  const kept = pieces.filter(piece => {
    const rawKey = piece.split('=')[0];
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      return true; // a malformed escape: not one of ours
    }
    return !(AD_CLICK_PARAMS.has(key) || SUBSCRIBER_PARAMS.has(key) || SHARED_LINK_CLICK_PARAMS.has(key));
  });
  if (kept.length === pieces.length) return url;
  // Split at the parser's '#' itself: `hash` is '' for a bare trailing '#'
  // that `href` still writes. A '#' can't appear before the fragment in
  // `href` (the parser percent-encodes it), so the first one starts it.
  const hashAt = href.indexOf('#');
  const beforeHash = hashAt === -1 ? href : href.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : href.slice(hashAt);
  const base = beforeHash.slice(0, beforeHash.length - search.length);
  return base + (kept.length ? `?${kept.join('&')}` : '') + fragment;
}
