import { Router, Request, Response } from 'express';
import {
  getProductBySlug,
  getDailyMinHistoryForNormalizedUrl,
  getStatsForNormalizedUrl,
  listAllSlugs,
  getCommunityDealFeed,
} from '../db/queries.js';
import { publicProductKey, publicProductUrl } from '../lib/normalize-url.js';
import { publicDisplayName } from '../lib/placeholder-name.js';

/**
 * Public, anonymous endpoints for product price history at /p/<slug>. NO
 * auth middleware — these are intentionally exposed to drive-by traffic +
 * SEO. Privacy: aggregated-only data, daily MIN granularity, no per-user
 * fields. See docs/superpowers/specs/2026-05-06-public-product-pages-design.md
 */

const router = Router();

const PUBLIC_BASE_URL = 'https://prices.schultzsolutions.tech';

router.get('/products/:slug', (req: Request, res: Response) => {
  // Express types mark dynamic params as `string | string[]`. URL routing
  // never produces arrays for our :slug segment, but we coerce to string
  // defensively to satisfy the type checker.
  const slug = String(req.params.slug ?? '');
  const product = getProductBySlug(slug);
  if (!product) {
    res.status(404).json({ error: 'Product not found' });
    return;
  }
  // product.key follows the page's tracker (its current normalized_url), so
  // a scheduler re-key after a redirect doesn't empty the page.
  const stats = getStatsForNormalizedUrl(product.key);
  const price_history = getDailyMinHistoryForNormalizedUrl(product.key);
  // 15-minute cache: aggregations are cheap to recompute; this just smooths
  // burst traffic from search engines and from a dashboard linking back.
  res.set('Cache-Control', 'public, max-age=900, s-maxage=900');
  res.json({
    slug: product.slug,
    display_name: publicDisplayName(product.display_name),
    // Cleaned: an old stored key could still carry share parameters
    // (an Amazon list id, an affiliate linkId).
    normalized_url: publicProductKey(product.key),
    // A real link to the product (the key above is lowercased, and store
    // paths can be case-sensitive), cleaned the same way; null if none.
    product_url: publicProductUrl(product.tracker_url, product.key),
    lowest_current_price: stats.lowest_current_price,
    lowest_ever_price: stats.lowest_ever_price,
    sample_count: stats.sample_count,
    first_observed: stats.first_observed,
    price_history,
  });
});

/**
 * Community deal feed — public anonymous "biggest threshold-beating drops
 * across opted-in users in the last 7 days." No auth, 5-min cache.
 * See docs/superpowers/specs/2026-05-06-community-deal-feed-design.md
 */
router.get('/deals', (_req: Request, res: Response) => {
  const entries = getCommunityDealFeed(50);
  res.set('Cache-Control', 'public, max-age=300, s-maxage=300');
  res.json({ entries, generated_at: new Date().toISOString() });
});

/**
 * Sitemap handler — registered at the app root in index.ts (NOT under
 * /api). Re-exported here so the route module owns the URL-building logic
 * close to the slug helpers.
 */
export function sitemapHandler(_req: Request, res: Response): void {
  const slugs = listAllSlugs();
  // Static public surfaces always present in the sitemap (no params).
  const staticEntries = [
    `  <url><loc>${PUBLIC_BASE_URL}/deals</loc></url>`,
  ];
  const slugEntries = slugs.map(
    s => `  <url><loc>${PUBLIC_BASE_URL}/p/${encodeURIComponent(s.slug)}</loc></url>`,
  );
  const urls = [...staticEntries, ...slugEntries].join('\n');
  const body =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls + (urls ? '\n' : '') +
    '</urlset>\n';
  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');
  res.status(200).send(body);
}

export default router;
