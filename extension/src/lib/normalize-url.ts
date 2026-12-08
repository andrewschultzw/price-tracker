import { canonicalDomain } from './domains.js';

// Mirrors server/src/lib/normalize-url.ts (normalizeTrackerUrl) and the
// ASIN patterns in server/src/lib/affiliate.ts. The badge and duplicate
// check compare this key to the server's normalized_url, so the two must
// agree; normalize-url.test.ts here is the drift detector.

/**
 * Tracking / affiliate query parameters to strip during normalization, on
 * every host. Extend this list if new retailer tracking noise is observed —
 * never remove an entry without verifying it doesn't disambiguate a product.
 */
const TRACKING_PARAMS = new Set([
  'tag', 'ref', 'ref_', '_encoding', 'psc', 'srsltid',
  'cm_sp', 'cm_cat', 'cm_ite', 'cm_lm', 'cm_pla', 'cm_re',
  '_gl',
  'social_share', 'linkcode', 'linkid', 'ascsubtag', 'creative', 'creativeasin',
  'colid', 'coliid', 'crid', 'dib', 'dib_tag', 'content-id', 'ref_src',
]);

/** Further params stripped on Amazon hosts only. */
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

const AMAZON_ASIN_PATH_RE =
  /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/asin|product-reviews)\/([A-Z0-9]{10})(?:[/?#]|$)/i;
const AMAZON_TITLE_DP_RE = /\/[^/]+\/dp\/([A-Z0-9]{10})(?:[/?#]|$)/i;

/**
 * Produce a canonical key for a tracker URL so two users adding the
 * "same product" via different URL variants land on the same string.
 * Pure; deterministic; returns null on malformed input so callers can
 * store null and skip overlap matching safely.
 *
 * Amazon product links key on the ASIN alone (`amazon.com/dp/<asin>`).
 * Everything else: parse → canonical domain → lowercase path → drop
 * tracking params → sort remaining params → strip trailing slash and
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
    const m = parsed.pathname.match(AMAZON_ASIN_PATH_RE) ?? parsed.pathname.match(AMAZON_TITLE_DP_RE);
    if (m) return `amazon.com/dp/${m[1].toLowerCase()}`;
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
