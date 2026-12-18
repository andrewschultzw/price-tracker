import { createHash } from 'crypto';
import { buildSlug } from './build-slug.js';
import { canonicalDomain } from './domains.js';

/**
 * Names and slugs for public product pages (/p/<slug>, the deals feed, the
 * sitemap). A public page shows only product-level data: the title a scrape
 * read from the store's page (public_product_slugs.product_title), never a
 * user's tracker name, which is that user's own label ("... (Dad)") and may
 * hold private notes. Until a page has a scraped title it shows a neutral
 * "<Store> product" label and its slug is built from the product key alone.
 */

const STORE_NAMES: Record<string, string> = {
  'amazon.com': 'Amazon',
  'newegg.com': 'Newegg',
  'bestbuy.com': 'Best Buy',
  'walmart.com': 'Walmart',
  'target.com': 'Target',
  'ebay.com': 'eBay',
  'bhphotovideo.com': 'B&H Photo',
  'costco.com': 'Costco',
  'homedepot.com': 'Home Depot',
  'lowes.com': "Lowe's",
  'microcenter.com': 'Micro Center',
  'adorama.com': 'Adorama',
  'aliexpress.com': 'AliExpress',
  'etsy.com': 'Etsy',
};

/** "Amazon product", "shop.example product"; "Product" if the key has no host. */
export function neutralProductLabel(productKey: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(productKey) ? productKey : `https://${productKey}`;
  const domain = canonicalDomain(withScheme);
  if (!domain) return 'Product';
  return `${STORE_NAMES[domain] ?? domain} product`;
}

/** What a public surface shows for a page: its scraped title, else the neutral label. */
export function publicProductName(productTitle: string | null | undefined, productKey: string): string {
  return productTitle && productTitle.trim() ? productTitle : neutralProductLabel(productKey);
}

/**
 * Slug for a page with no scraped title yet: the product key's hash only.
 * `extra` lengthens the hash for the (practically impossible) case where
 * the shorter one is taken.
 */
export function untitledSlug(productKey: string, extra = 0): string {
  return createHash('sha256').update(productKey).digest('hex').slice(0, 12 + extra);
}

/** Slug once a page has its scraped title: "<title words>-<hash>". */
export function titledSlug(title: string, productKey: string, extra = 0): string {
  const slug = buildSlug(title, productKey);
  // buildSlug ends in the key hash's first 6 characters; continue that hash.
  return extra === 0 ? slug : `${slug}${untitledSlug(productKey, extra).slice(6, 6 + extra)}`;
}
