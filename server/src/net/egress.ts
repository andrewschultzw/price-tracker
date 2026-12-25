/**
 * Outbound requests to addresses users choose (store pages, webhooks, ntfy,
 * push endpoints). Users other than the admin may only reach public
 * addresses: private, loopback, link-local (incl. cloud metadata), CGNAT,
 * unique-local and the like are refused, for IPv4, IPv6 and IPv4-mapped
 * IPv6. The admin is trusted with the LAN (e.g. a self-hosted ntfy).
 *
 * The check is on the resolved address, and the connection is made to the
 * address that was checked (a custom `lookup`), so DNS rebinding can't swap
 * in a private address after the check. Redirects are followed here, one hop
 * at a time, each hop checked the same way. Browser scraping goes through
 * egress-proxy.ts, which applies the same lookup.
 */
import { AsyncLocalStorage } from 'async_hooks';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { pipeline, Writable } from 'stream';
import zlib from 'zlib';
import type { LookupFunction } from 'net';
import { getDb } from '../db/connection.js';
import { isPrivateItem } from '../db/private-items.js';
import { logger } from '../logger.js';

/** What a user is told. The log says why. */
export const NOT_ALLOWED = "That address isn't allowed.";

/** The reason for any scheme but http(s); the scheme itself isn't kept (see assertAllowedUrl). */
export const NOT_HTTP = 'not http(s)';

export class EgressBlockedError extends Error {
  constructor(readonly host: string, readonly address: string, readonly reason: string) {
    super(NOT_ALLOWED);
    this.name = 'EgressBlockedError';
  }
}

export interface EgressPolicy {
  /** Admin only: the LAN and loopback are reachable. */
  allowPrivate: boolean;
}

export const PUBLIC_ONLY: EgressPolicy = { allowPrivate: false };
export const ADMIN_POLICY: EgressPolicy = { allowPrivate: true };

export function policyForRole(role: string | undefined | null): EgressPolicy {
  return role === 'admin' ? ADMIN_POLICY : PUBLIC_ONLY;
}

/** The policy for requests made on a user's behalf (an unknown user gets public only). */
export function policyForUser(userId: number | null | undefined): EgressPolicy {
  if (userId == null) return PUBLIC_ONLY;
  const row = getDb().prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role: string } | undefined;
  return policyForRole(row?.role);
}

/**
 * The policy for loading an item's own pages: its owner's, but public only for
 * an item another app added (db/private-items.ts).
 */
export function policyForItem(item: { user_id: number | null; app_key_id?: number | null }): EgressPolicy {
  return isPrivateItem(item) ? PUBLIC_ONLY : policyForUser(item.user_id);
}

// Notifications: one user's alert fans out through many senders, so the
// policy is set once around the fan-out (withEgressPolicy) instead of being
// passed through every sender. Outside any scope it is public only, so a
// path that forgets to set it fails closed (an admin's LAN target refused),
// never open.
const policyScope = new AsyncLocalStorage<EgressPolicy>();

/** Run fn (and everything it awaits) with this egress policy. */
export function withEgressPolicy<T>(policy: EgressPolicy, fn: () => T): T {
  return policyScope.run(policy, fn);
}

/** The policy set by the nearest withEgressPolicy, else public only. */
export function currentEgressPolicy(): EgressPolicy {
  return policyScope.getStore() ?? PUBLIC_ONLY;
}

// ---------------------------------------------------------------------------
// Address classification

const V4: [string, number, string][] = [
  ['0.0.0.0', 8, 'this network'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'carrier-grade NAT'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local'],
  ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'IETF protocol assignments'],
  ['192.0.2.0', 24, 'documentation'],
  ['192.88.99.0', 24, '6to4 relay'],
  ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'benchmarking'],
  ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved'],
];
const V6: [string, number, string][] = [
  ['::', 128, 'unspecified'],
  ['::1', 128, 'loopback'],
  ['64:ff9b:1::', 48, 'local NAT64'],
  ['100::', 64, 'discard'],
  ['2001:db8::', 32, 'documentation'],
  ['fc00::', 7, 'unique-local'],
  ['fe80::', 10, 'link-local'],
  ['fec0::', 10, 'site-local'],
  ['ff00::', 8, 'multicast'],
];

const lists = (() => {
  const out = new Map<string, net.BlockList>();
  for (const [addr, prefix, reason] of V4) {
    const l = out.get(reason) ?? new net.BlockList();
    l.addSubnet(addr, prefix, 'ipv4');
    out.set(reason, l);
  }
  for (const [addr, prefix, reason] of V6) {
    const l = out.get(reason) ?? new net.BlockList();
    l.addSubnet(addr, prefix, 'ipv6');
    out.set(reason, l);
  }
  return out;
})();

/** An IPv4 address carried inside an IPv6 one (mapped, compatible, NAT64, 6to4), if any. */
function embeddedV4(ip6: string): string | null {
  const groups = expandV6(ip6);
  if (!groups) return null;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero = (from: number, to: number) => groups.slice(from, to).every(g => g === 0);
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (deprecated compatible)
  if (zero(0, 5) && (groups[5] === 0xffff || groups[5] === 0)) return v4(groups[6], groups[7]);
  // 64:ff9b::a.b.c.d (well-known NAT64)
  if (groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6)) return v4(groups[6], groups[7]);
  // 2002:AABB:CCDD::/48 (6to4)
  if (groups[0] === 0x2002) return v4(groups[1], groups[2]);
  return null;
}

/** Eight 16-bit groups, or null if it doesn't parse. */
function expandV6(ip: string): number[] | null {
  let s = ip.split('%')[0];
  // A trailing dotted IPv4 part becomes two groups.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const p = dotted[1].split('.').map(Number);
    if (p.some(n => n > 255)) return null;
    s = s.slice(0, -dotted[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string) => (h === '' ? [] : h.split(':').map(x => parseInt(x, 16)));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill(0), ...tail];
  return groups.length === 8 && groups.every(g => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Why an address may not be reached by non-admins, or null if it's public. */
export function blockedReason(ip: string): string | null {
  const family = net.isIP(ip);
  if (family === 4) {
    for (const [reason, list] of lists) if (list.check(ip, 'ipv4')) return reason;
    return null;
  }
  if (family === 6) {
    for (const [reason, list] of lists) if (list.check(ip, 'ipv6')) return reason;
    const inner = embeddedV4(ip);
    if (inner) {
      const r = blockedReason(inner);
      if (r) return `${r} (in IPv6)`;
    }
    return null;
  }
  return 'not an IP address';
}

// ---------------------------------------------------------------------------
// Resolution: a `lookup` that only ever hands back checked addresses

type LookupAddress = { address: string; family: number };

/**
 * A net/http `lookup` that resolves the host and refuses it if ANY of its
 * addresses is blocked (so a round-robin can't slip a private one in).
 * The socket then connects to an address from this very answer.
 */
export function checkedLookup(policy: EgressPolicy): LookupFunction {
  return ((hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = addresses as LookupAddress[];
      if (!policy.allowPrivate) {
        for (const a of list) {
          const reason = blockedReason(a.address);
          if (reason) {
            logger.warn({ host: hostname, address: a.address, reason }, 'egress: blocked a non-public address');
            return callback(new EgressBlockedError(hostname, a.address, reason));
          }
        }
      }
      if (list.length === 0) return callback(Object.assign(new Error(`no addresses for ${hostname}`), { code: 'ENOTFOUND' }));
      if (options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  }) as LookupFunction;
}

/** Refuse an IP-literal host right away (sockets skip `lookup` for literals). */
export function checkLiteralHost(hostname: string, policy: EgressPolicy): void {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (policy.allowPrivate || !net.isIP(bare)) return;
  const reason = blockedReason(bare);
  if (reason) {
    logger.warn({ host: bare, reason }, 'egress: blocked a non-public address');
    throw new EgressBlockedError(bare, bare, reason);
  }
}

/**
 * Check a URL a user is saving (a store page, a webhook): http(s) only, and
 * for non-admins every address its host resolves to must be public. The
 * fetch-time check is the real guard (DNS can change); this is so users hear
 * about it when they save. Throws EgressBlockedError.
 *
 * `mustExist`: also for a name that doesn't exist, which is otherwise the
 * fetch's to report. The caller then can't tell it from a name inside.
 */
export async function assertAllowedUrl(raw: string, policy: EgressPolicy, { mustExist = false } = {}): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // No host: callers log `host`, and raw text that didn't parse can hold
    // anything (a webhook token, say). The fixed reason is all the log gets.
    throw new EgressBlockedError('', '', 'not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    // Fixed text only: `user:password` parses with `user:` as its scheme,
    // and an odd scheme's host can be anything the user typed.
    logger.warn('egress: blocked a non-http(s) URL');
    throw new EgressBlockedError('', '', NOT_HTTP);
  }
  if (policy.allowPrivate) return;
  checkLiteralHost(url.hostname, policy);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return;
  await new Promise<void>((resolve, reject) => {
    checkedLookup(policy)(host, { all: true }, (err: NodeJS.ErrnoException | null) => {
      if (mustExist && err?.code === 'ENOTFOUND') return reject(new EgressBlockedError(host, '', 'no such name'));
      // Not resolving is the fetch's problem to report, not a policy refusal.
      if (err && !(err instanceof EgressBlockedError)) return resolve();
      if (err) return reject(err);
      resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// A fetch that enforces the policy on every hop

export interface EgressFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
  /** 'follow' (default, each hop checked) or 'manual'. */
  redirect?: 'follow' | 'manual';
  /** Response body cap; larger bodies fail the request. Default 5 MB. */
  maxBytes?: number;
  /** Refuse a packed answer, so that maxBytes counts what really arrives. */
  refusePacked?: boolean;
}

const MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
// A silent socket fails the request, and no request (all its redirect hops
// together) lives longer than the deadline, whatever the far end does. Callers may also pass a signal.
const IDLE_TIMEOUT_MS = 20_000;
export const REQUEST_DEADLINE_MS = 30_000;
// Node's http sends no User-Agent; some webhook hosts refuse requests without one.
const DEFAULT_USER_AGENT = 'PriceTracker (+https://prices.schultzsolutions.tech)';

/**
 * Like fetch(url, init), but the connection goes only to addresses the policy
 * allows, checked after resolution and pinned. Returns a standard Response
 * whose `url` is the final URL. Throws EgressBlockedError for a refused hop.
 */
export async function egressFetch(rawUrl: string, init: EgressFetchInit, policy: EgressPolicy): Promise<Response> {
  let url = new URL(rawUrl);
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  let headers: Record<string, string> = { ...(init.headers ?? {}) };
  const origin = url.origin;
  const deadlineAt = Date.now() + REQUEST_DEADLINE_MS;

  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new EgressBlockedError('', '', NOT_HTTP);
    }
    checkLiteralHost(url.hostname, policy);
    const res = await requestOnce(url, method, headers, body, init.signal, policy, init.maxBytes ?? DEFAULT_MAX_BYTES, deadlineAt, init.refusePacked);
    const location = res.headers.get('location');
    if (init.redirect !== 'manual' && [301, 302, 303, 307, 308].includes(res.status) && location) {
      if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects from ${origin}`);
      const next = new URL(location, url);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^content-/i.test(k)));
      }
      // Credentials are for the origin they were given to.
      if (next.origin !== url.origin) {
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(authorization|cookie)$/i.test(k)));
      }
      url = next;
      continue;
    }
    Object.defineProperty(res, 'url', { value: url.href });
    return res;
  }
}

/** egressFetch under the current notification policy (withEgressPolicy). */
export function notifyFetch(url: string, init: EgressFetchInit): Promise<Response> {
  return egressFetch(url, init, currentEgressPolicy());
}

/**
 * What a test-send tells the user when the request itself failed (no HTTP
 * answer): the refusal, or a generic line. The detail goes to the log, so a
 * user can't use the error text to map hosts and ports from our server.
 */
export function sendFailureMessage(err: unknown, channel: string): string {
  if (err instanceof EgressBlockedError) return NOT_ALLOWED;
  logger.warn({ channel, err: err instanceof Error ? err.message : String(err) }, 'notification request failed');
  return "Couldn't reach that address.";
}

function requestOnce(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | Buffer | undefined,
  signal: AbortSignal | undefined,
  policy: EgressPolicy,
  maxBytes: number,
  deadlineAt: number,
  refusePacked = false,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const lib = url.protocol === 'https:' ? https : http;
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body);

    // Settles exactly once; whatever happens, the timers and the abort
    // listener go and the request is torn down.
    let req: http.ClientRequest | undefined;
    let settled = false;
    let gotResponse = false;
    const finish = (err: unknown, value?: Response) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        req?.destroy();
        reject(err);
      } else {
        resolve(value!);
      }
    };
    const onAbort = () => finish(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const deadline = setTimeout(
      () => finish(new Error(`request to ${url.host} took over ${REQUEST_DEADLINE_MS}ms`)),
      Math.max(0, deadlineAt - Date.now()),
    );

    try {
      req = lib.request(url, {
        method,
        headers: {
          'user-agent': DEFAULT_USER_AGENT,
          'accept-encoding': 'gzip, deflate, br',
          ...headers,
          ...(payload ? { 'content-length': String(payload.length) } : {}),
        },
        lookup: checkedLookup(policy),
        // No connection reuse: every request resolves and checks afresh.
        agent: false,
      }, res => {
        gotResponse = true;
        const chunks: Buffer[] = [];
        let size = 0;
        const status = res.statusCode ?? 0;
        const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
        // zlib rejects empty input, so a body-less reply that still names an
        // encoding is read as-is (it has no bytes to decode).
        const noBody = nullBody || res.headers['content-length'] === '0';
        const enc = noBody ? '' : String(res.headers['content-encoding'] || '').toLowerCase();
        if (refusePacked && enc && enc !== 'identity') return finish(new Error(`a packed answer from ${url.host}`));
        const decoder = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
          : enc === 'deflate' ? zlib.createInflate()
            : enc === 'br' ? zlib.createBrotliDecompress()
              : null;
        const collect = new Writable({
          write(c: Buffer, _enc, done) {
            size += c.length;
            if (size > maxBytes) return done(new Error(`response from ${url.host} over ${maxBytes} bytes`));
            chunks.push(c);
            done();
          },
        });
        // pipeline: an error or early close anywhere (a dropped connection
        // mid-body, a corrupt gzip stream) fails the whole chain.
        const onDone = (err: Error | null | undefined) => {
          if (err) return finish(err);
          try {
            const h = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined || /^content-(encoding|length)$/i.test(k)) continue;
              for (const one of Array.isArray(v) ? v : [v]) h.append(k, one);
            }
            finish(null, new Response(nullBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage, headers: h }));
          } catch (e) {
            // A status or header the Fetch API won't represent.
            finish(e);
          }
        };
        if (decoder) pipeline(res, decoder, collect, onDone);
        else pipeline(res, collect, onDone);
      });
    } catch (err) {
      // An invalid header value throws here, before any request exists.
      return finish(err);
    }
    req.on('error', err => finish(err));
    // Once a response arrives, the pipeline above owns the outcome (a body
    // cut short fails it); before that, a closed connection is a failure.
    req.on('close', () => {
      if (!gotResponse) finish(new Error(`connection to ${url.host} closed before a response`));
    });
    req.setTimeout(IDLE_TIMEOUT_MS, () => finish(new Error(`no response from ${url.host} in ${IDLE_TIMEOUT_MS}ms`)));
    if (payload) req.write(payload);
    req.end();
  });
}
