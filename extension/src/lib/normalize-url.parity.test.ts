import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Drift detector for the parameter lists the extension mirrors from
 * server/src/lib/normalize-url.ts. The popup's duplicate check compares
 * its key to the server's normalized_url, so a parameter stripped on one
 * side only makes the same product look new. Same approach as
 * url-guard.parity.test.ts: read both sources, extract each Set literal,
 * compare as sets. The lists only; the behaviour is checked by the
 * matching cases in normalize-url.test.ts.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = readFileSync(resolve(__dirname, '../../../server/src/lib/normalize-url.ts'), 'utf8');
const EXTENSION = readFileSync(resolve(__dirname, './normalize-url.ts'), 'utf8');

function extractSet(source: string, name: string): Set<string> {
  const match = source.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`));
  if (!match) throw new Error(`Couldn't locate ${name}`);
  // Drop comments (whole-line and trailing), then take every quoted entry.
  const body = match[1].split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');
  return new Set([...body.matchAll(/(['"`])([^'"`]+)\1/g)].map(m => m[2]));
}

describe.each(['TRACKING_PARAMS', 'AD_CLICK_PARAMS', 'AFFILIATE_PARAMS', 'SUBSCRIBER_PARAMS', 'EBAY_PARAMS', 'AMAZON_PARAMS'])('%s: extension/server parity', name => {
  const server = extractSet(SERVER, name);
  const extension = extractSet(EXTENSION, name);

  it('sanity: the server list is not empty', () => {
    expect(server.size).toBeGreaterThan(3);
  });

  it('the extension list is an exact mirror of the server list', () => {
    expect([...server].filter(p => !extension.has(p)), 'missing from the extension').toEqual([]);
    expect([...extension].filter(p => !server.has(p)), 'extra in the extension').toEqual([]);
  });
});

describe('isEbayHost: extension/server parity', () => {
  const re = (src: string) => src.match(/function isEbayHost[^{]*\{([\s\S]*?)\n\}/)?.[1];
  it('the host check is the same on both sides', () => {
    expect(re(SERVER)).toBeTruthy();
    expect(re(EXTENSION)).toBe(re(SERVER));
  });
});
