import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTrackerUrl as extensionKey } from './normalize-url.js';
import { normalizeTrackerUrl as serverKey } from '../../../server/src/lib/normalize-url.js';

/**
 * Drift detector for the keys themselves. The popup's badge and duplicate
 * check compare the extension's key with the server's normalized_url, so
 * the two functions must give the same key for every URL. This runs both
 * (the server's by relative import: it is pure, with no imports outside
 * server/src/lib) over one URL list and requires identical output.
 *
 * The hosts come from the server's own lists (its store aliases, Amazon
 * storefronts and regional stores), read from source, so a store added on
 * one side only is covered without editing this test. All ids are made up.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(__dirname, '../../../server/src/lib', p), 'utf8');

function quoted(body: string): string[] {
  return [...body.matchAll(/'([^']+)'/g)].map(m => m[1]);
}
function arrayLiteral(source: string, name: string): string[] {
  const m = source.match(new RegExp(`const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\];`));
  if (!m) throw new Error(`Couldn't locate ${name}`);
  return quoted(m[1]);
}

const REGIONAL = arrayLiteral(read('normalize-url.ts'), 'REGIONAL_STORES');
const STOREFRONTS = arrayLiteral(read('affiliate.ts'), 'AMAZON_HOST_SUFFIXES');
const aliasBody = read('domains.ts').match(/const ALIASES[^=]*=\s*\{([\s\S]*?)\n\};?\n/);
if (!aliasBody) throw new Error("Couldn't locate ALIASES");
// Keys and values both: every alias host and every brand domain.
const ALIAS_HOSTS = quoted(aliasBody[1].split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n'));

const OTHER_HOSTS = [
  'shop.example', 'amzn.eu', 'amazon.example', 'notamazon.com', 'amazon.co', 'amazon.com.evil.example',
  'ebay.co.uk.example', 'music.amazon.com', 'bestbuy.com', 'walmart.com', 'target.com', 'newegg.io',
];

const HOSTS = [...new Set([...REGIONAL, ...STOREFRONTS, ...ALIAS_HOSTS, ...OTHER_HOSTS])];
const PREFIXES = ['', 'www.', 'smile.', 'm.', 'WWW.'];
const SUFFIXES = ['', '.', ':8443', '.:8443'];
const PATHS = [
  '',
  '/',
  '/dp/B0FAKE0001',
  '/dp/b0fake0001/',
  '/Fake-Widget-3000/dp/B0FAKE0001/ref=sr_1_1?qid=1&sr=8-1&th=1',
  '/gp/product/B0FAKE0001?psc=1&linkCode=ll1&tag=made-up-20',
  '/gp/aw/d/B0FAKE0001',
  '/exec/obidos/ASIN/B0FAKE0001',
  '/product-reviews/B0FAKE0001',
  '/hz/wishlist/ls?colid=FAKELIST&coliid=IFAKE&linkId=abc',
  '/itm/100000000001?mkcid=1&campid=5330000000&siteid=0',
  '/en-ca/product/fake-widget/10000001/',
  '/ip/Fake-Widget/100000001?athbdg=L1600&utm_source=x',
  '/d/FAKE123',
  '/p?id=5&sid=9&color=Red&gclid=FAKE&mc_eid=FAKE#reviews',
];

const corpus: string[] = ['not a url', '', 'https://', 'mailto:nobody@example.test', 'https://a.co/d/FAKE123',
  'https://amzn.to/3FAKE', 'https://amzn.eu/d/FAKE123', 'https://ebay.to/abc', 'https://etsy.me/abc'];
for (const host of HOSTS) {
  for (const prefix of PREFIXES) {
    for (const suffix of SUFFIXES) {
      for (const path of PATHS) corpus.push(`https://${prefix}${host}${suffix}${path}`);
    }
  }
}

describe('normalizeTrackerUrl: extension and server give the same key', () => {
  it('sanity: the lists were read, and the corpus covers every regional store and storefront', () => {
    expect(REGIONAL.length).toBeGreaterThan(10);
    expect(STOREFRONTS.length).toBeGreaterThan(10);
    expect(ALIAS_HOSTS.length).toBeGreaterThan(20);
    for (const store of [...REGIONAL, ...STOREFRONTS]) {
      expect(corpus.some(u => u.includes(`//www.${store}/dp/`)), store).toBe(true);
    }
    expect(corpus.length).toBeGreaterThan(5000);
  });

  it('every URL in the corpus keys the same on both sides', () => {
    const differ = corpus
      .map(url => ({ url, server: serverKey(url), extension: extensionKey(url) }))
      .filter(r => r.server !== r.extension);
    expect(differ.slice(0, 10)).toEqual([]);
    expect(differ.length).toBe(0);
  });

  it('the corpus exercises the regional rule (it would catch the old collapse)', () => {
    expect(serverKey('https://www.amazon.co.uk/dp/B0FAKE0001')).toBe('amazon.co.uk/dp/b0fake0001');
    expect(serverKey('https://www.ebay.de/itm/100000000001')).toBe('ebay.de/itm/100000000001');
  });
});
