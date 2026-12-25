import { STORE_CURRENCIES } from './currency.js';
import { canonicalDomain } from './domains.js';

/** Every Amazon store, also those canonicalDomain has no alias for, and the short links that lead to any of them. */
const AMAZON = ['amazon.com', 'a.co', 'amzn.to', 'amzn.eu', 'amzn.com', ...Object.keys(STORE_CURRENCIES).filter(s => s.startsWith('amazon.'))];

/** The shop a link is on, or null for one that names none. */
function shopOf(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' && protocol !== 'http:') return null;
  // A phone's page is the same shop's: m.shop.example, but never m.com.
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '').replace(/^(?:m|mobile)\.(?=[^.]+\.)/, '');
  if (AMAZON.some(a => host === a || host.endsWith(`.${a}`))) return 'amazon.com';
  return canonicalDomain(`https://${host}`) || null;
}

/** Whether two links are at the same shop; its regional stores and short links count as one. */
export function sameShop(a: string, b: string): boolean {
  const shop = shopOf(a);
  return shop !== null && shop === shopOf(b);
}
