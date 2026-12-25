import { isIP } from 'net';
import { config } from '../config.js';
import { egressFetch, PUBLIC_ONLY } from '../net/egress.js';
import { getNextUserAgent } from '../scraper/user-agents.js';
import { PICTURE_LIMITS as L } from './limits.js';

/**
 * Fetching a product picture. Its address is written by the store's page, so
 * it is treated as hostile: whoever's item it is, an admin's too, the request
 * goes to public addresses only (net/egress.ts checks the resolved address of
 * every hop and connects to that one), over https on the usual port, and
 * never to this site itself.
 */

/** Why an address, an answer or an image isn't taken. For the log; it never quotes the address. */
export class PictureRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'PictureRefused';
  }
}

/** Pictures aren't taken from these, nor from anything under them: Amazon's picture servers and shops. */
const NOT_FROM: ReadonlySet<string> = new Set([
  'media-amazon.com', 'ssl-images-amazon.com', 'images-amazon.com',
  ...[
    'com', 'ca', 'com.mx', 'com.br', 'co.uk', 'ie', 'de', 'fr', 'it', 'es', 'nl', 'com.be', 'se', 'pl', 'com.tr',
    'ae', 'sa', 'eg', 'co.za', 'in', 'co.jp', 'sg', 'com.au', 'cn',
  ].map(end => `amazon.${end}`),
]);

/** Whether the host is in the set, or under one that is: by whole names, never by a part of one. */
function isUnder(host: string, set: ReadonlySet<string>): boolean {
  const labels = host.split('.');
  return labels.some((_label, i) => set.has(labels.slice(i).join('.')));
}

/** The app's own host, and its parent domain with everything under it when that has two labels or more. */
function isOurs(host: string, publicUrl: string): boolean {
  const app = new URL(publicUrl).hostname;
  if (host === app) return true;
  if (isIP(app)) return false;
  const parent = app.split('.').slice(1).join('.');
  return parent.includes('.') && (host === parent || host.endsWith(`.${parent}`));
}

/**
 * The address to ask, or PictureRefused. `base`: the address that redirected
 * here. A page's http address is asked over https; a redirect to http is refused.
 */
export function pictureAddress(raw: string, base?: string, publicUrl: string = config.publicUrl): URL {
  if (raw.length > L.addressMaxLength) throw new PictureRefused('the address is too long');
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new PictureRefused('not an address');
  }
  if (url.protocol === 'http:' && base === undefined && url.port === '') url.protocol = 'https:';
  if (url.protocol !== 'https:') throw new PictureRefused('not https');
  if (url.port !== '') throw new PictureRefused('not the usual port');
  if (url.username || url.password) throw new PictureRefused('a name or password in the address');
  const host = url.hostname;
  if (isIP(host.replace(/^\[|\]$/g, ''))) throw new PictureRefused('a bare IP address');
  if (!host.includes('.') || host.endsWith('.')) throw new PictureRefused('not a full host name');
  if (isOurs(host, publicUrl)) throw new PictureRefused('our own site');
  if (isUnder(host, NOT_FROM)) throw new PictureRefused('a site pictures are not taken from');
  return url;
}

/** The bytes at this address, not looked at yet. Throws for anything but a plain 200 within the limits. */
export async function fetchPicture(raw: string, stop?: AbortSignal): Promise<Buffer> {
  const limit = AbortSignal.timeout(L.downloadTimeoutMs);
  const signal = stop ? AbortSignal.any([limit, stop]) : limit;
  const headers = {
    // Not the fetcher's default: that one names this site.
    'user-agent': getNextUserAgent(),
    accept: 'image/webp,image/png,image/jpeg;q=0.9',
    'accept-encoding': 'identity',
  };
  let url = pictureAddress(raw);
  let left: number = L.downloadMaxBytes; // for all hops together
  for (let hop = 0; ; hop++) {
    const res = await egressFetch(url.href, { headers, signal, redirect: 'manual', maxBytes: left, refusePacked: true }, PUBLIC_ONLY);
    const location = res.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(res.status) && location) {
      if (hop >= L.maxRedirects) throw new PictureRefused('too many redirects');
      url = pictureAddress(location, url.href);
      left -= (await res.arrayBuffer()).byteLength;
      continue;
    }
    if (res.status !== 200) throw new PictureRefused(`answered ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}
