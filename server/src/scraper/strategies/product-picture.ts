/**
 * The address of the product's picture, as the store's page names it. Only
 * the address: it is fetched later, and treated as hostile (pictures/fetch.ts).
 * From the page's own product data, else the picture the page gives for
 * sharing (og:image). Amazon's pages aren't read for pictures.
 *
 * Whatever a page holds, looking through it takes time in proportion to its
 * length: everything else in the app waits meanwhile.
 */
import { isAmazonFamilyHost } from '../../lib/normalize-url.js';
import { logger } from '../../logger.js';
import { isPageProduct, OTHER_PRODUCT_KEYS, pageRefOf, refersToPage, type PageRef } from './jsonld.js';
import { decodeEntities } from './product-title.js';

export interface PagePicture {
  url: string;
  /**
   * It came with the product's own data. A share picture may be a shop's
   * logo or belong to an error page, so on a page without a price it says
   * nothing about the product.
   */
  fromProduct: boolean;
}

/** An address as a page writes it, made whole; null if it isn't one a picture can have. */
export function pictureAt(raw: unknown, page: string, fromProduct: boolean): PagePicture | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_ADDRESS) return null;
  try {
    const url = new URL(raw.trim(), page);
    return url.protocol === 'https:' || url.protocol === 'http:' ? { url: url.href, fromProduct } : null;
  } catch {
    return null;
  }
}

/** schema.org's image: an address, an ImageObject, or a list of either (its first). */
function imageOf(value: unknown, depth = 0): unknown {
  if (depth > 3 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return imageOf(value[0], depth + 1);
  const o = value as Record<string, unknown>;
  return imageOf(o.contentUrl ?? o.url, depth + 1);
}

type Product = Record<string, unknown>;
/** A page with more isn't one product's. */
const MAX_PRODUCTS = 200;
/** Of an address on the page. Also keeps a made-up one from costing time. */
const MAX_ADDRESS = 2048;

/** Add the products in the data, without those listed as other ones (OTHER_PRODUCT_KEYS) and those inside a product. */
function collectProducts(data: unknown, into: Product[]): void {
  if (!data || typeof data !== 'object' || into.length > MAX_PRODUCTS) return;
  // Plain loops: a list of pairs (Object.entries) gets slow when it is very long.
  if (Array.isArray(data)) {
    for (const value of data) collectProducts(value, into);
    return;
  }
  const obj = data as Product;
  if (isPageProduct(obj)) {
    into.push(obj);
    return;
  }
  for (const key of Object.keys(obj)) {
    if (!OTHER_PRODUCT_KEYS.has(key)) collectProducts(obj[key], into);
  }
}

const siteOf = (u: URL): string => u.hostname.replace(/^(?:www|m)\./, '');
/** Without empty parts and a slash at the end; '' for the front page. */
const pathOf = (u: URL): string => u.pathname.toLowerCase().split('/').filter(Boolean).map(part => `/${part}`).join('');

/** Two addresses that give one query field two values (`?id=1`, `?id=2`): two products. A variant is the same one. */
function queriesDiffer(a: URL, b: URL): boolean {
  const theirs = new Map(b.searchParams);
  return [...new Map(a.searchParams)].some(([k, v]) => k !== 'variant' && theirs.has(k) && theirs.get(k) !== v);
}

/**
 * Which page a product names, by its `url`, or without one by an `@id` that
 * is an address: this one, another one, or none (null). A store may write the
 * same page with or without a language or collection before it (/en/p/lamp, /p/lamp).
 */
function pageNamed(product: Product, page: URL, ref: PageRef): 'this' | 'other' | null {
  const id = product['@id'];
  for (const v of [product.url, typeof id === 'string' && /^\s?(?:https?:\/)?\//i.test(id) ? id : null]) {
    if (typeof v !== 'string') continue;
    if (v.length > MAX_ADDRESS) return 'other';
    if (!v.trim() || v.trim().startsWith('#') || !URL.canParse(v.trim(), page.href)) continue;
    const named = new URL(v.trim(), page.href);
    const [a, b] = [pathOf(named), pathOf(page)];
    if (!a && !named.search) continue; // the front page, as part of an id: no product's
    const same = refersToPage({ url: v }, ref) || (siteOf(named) === siteOf(page) && !!a && !!b && (a.endsWith(b) || b.endsWith(a)));
    return same && !queriesDiffer(named, page) ? 'this' : 'other';
  }
  return null;
}

/**
 * The page's own product: those that name this page, else those that name
 * none. One product may be written down several times (a review widget's copy,
 * often without a name); if they are different ones, there is no telling
 * whose the price is.
 */
function ownProduct(products: Product[], page: string): Product[] {
  const at = new URL(page);
  const ref = pageRefOf([page]);
  const named = products.map(product => ({ product, names: pageNamed(product, at, ref) }));
  const wanted = named.some(n => n.names === 'this') ? 'this' : null;
  const own = named.filter(n => n.names === wanted).map(n => n.product);
  const different = new Set(own.flatMap(p => (typeof p.name === 'string' ? [p.name.replace(/\s+/g, ' ').trim().toLowerCase()] : [])));
  return different.size <= 1 ? own : [];
}

/** What the page's JSON-LD scripts hold. Each part of the page is read once, however it is written. */
function* jsonLdTexts(html: string): Generator<string> {
  const end = /<\/script>/gi;
  for (const m of tags(html, 'script')) {
    const from = m.index + m[0].length;
    if (from < end.lastIndex || !/type=["']application\/ld\+json["']/i.test(m[0])) continue;
    end.lastIndex = from;
    const close = end.exec(html);
    if (!close) return;
    yield html.slice(from, close.index);
  }
}

function fromJsonLd(html: string, page: string): PagePicture | null {
  const products: Product[] = [];
  for (const text of jsonLdTexts(html)) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      continue; // not JSON: skipped, as for the price and the title
    }
    collectProducts(data, products);
    if (products.length > MAX_PRODUCTS) return null;
  }
  for (const product of ownProduct(products, page)) {
    const found = pictureAt(imageOf(product.image), page, true);
    if (found) return found;
  }
  return null;
}

/** An attribute of one tag. */
function attribute(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  const value = m?.[1] ?? m?.[2];
  return value ? decodeEntities(value) : null;
}

/** The page's tags of one kind. No `<` inside one, so a hostile page can't make the match run away. */
const tags = (html: string, name: string): Iterable<RegExpExecArray> => html.matchAll(new RegExp(`<${name}\\s[^<>]*>`, 'gi'));

function fromSharing(html: string, page: string): PagePicture | null {
  for (const [tag] of tags(html, 'meta')) {
    if (!/^og:image(?::secure_url|:url)?$/i.test(attribute(tag, 'property') ?? attribute(tag, 'name') ?? '')) continue;
    const found = pictureAt(attribute(tag, 'content'), page, false);
    if (found) return found;
  }
  return null;
}

/** Never throws: a picture never costs the price. `page`: where the page was read. `sharing`: whether the share picture will do. */
export function extractProductPicture(html: string, page: string, sharing: boolean): PagePicture | null {
  try {
    if (page.length > MAX_ADDRESS || isAmazonFamilyHost(new URL(page).hostname)) return null;
    return fromJsonLd(html, page) ?? (sharing ? fromSharing(html, page) : null);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Could not look for a picture on the page');
    return null;
  }
}
