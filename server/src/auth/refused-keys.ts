import { isIPv6 } from 'net';

/**
 * How often one address may come with an app key that doesn't work. Counted
 * before the key is looked up and given back when it works, all without
 * waiting for anything, so calls sent at once are counted one by one, and a
 * key that works uses up nothing. In memory; one address never counts for
 * another.
 */
export const REFUSED_PER_WINDOW = 20;
export const WINDOW_MS = 15 * 60 * 1000;
/** Addresses remembered at once; past it the oldest go first. */
const MAX_ADDRESSES = 20_000;

const tries = new Map<string, { count: number; until: number }>();

/** One IPv6 customer has a whole /64, so that counts as one address. */
function addressOf(ip: string | undefined): string {
  if (!ip) return '';
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split('%')[0].split('::');
  const first = head ? head.split(':') : [];
  const last = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last] : first;
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':');
}

/** Count a call. Seconds to wait when the address has used up its tries, else null; `first`: the first call refused so. */
export function takeTry(ip: string | undefined, now: number = Date.now()): { waitSeconds: number; first: boolean } | null {
  const address = addressOf(ip);
  let t = tries.get(address);
  if (!t || t.until <= now) {
    tries.delete(address);
    if (tries.size >= MAX_ADDRESSES) {
      for (const [a, old] of tries) if (old.until <= now) tries.delete(a);
      while (tries.size >= MAX_ADDRESSES) tries.delete(tries.keys().next().value!);
    }
    t = { count: 0, until: now + WINDOW_MS };
    tries.set(address, t);
  }
  t.count++;
  return t.count <= REFUSED_PER_WINDOW ? null
    : { waitSeconds: Math.ceil((t.until - now) / 1000), first: t.count === REFUSED_PER_WINDOW + 1 };
}

/** The key worked: the call doesn't count. */
export function giveBackTry(ip: string | undefined): void {
  const t = tries.get(addressOf(ip));
  if (t && t.count > 0) t.count--;
}

export function _resetTriesForTests(): void {
  tries.clear();
}
