import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import dns from 'dns';
import http from 'http';
import zlib from 'zlib';
import type { AddressInfo } from 'net';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  ADMIN_POLICY,
  assertAllowedUrl,
  blockedReason,
  currentEgressPolicy,
  EgressBlockedError,
  egressFetch,
  NOT_ALLOWED,
  NOT_HTTP,
  PUBLIC_ONLY,
  policyForRole,
  withEgressPolicy,
} from './egress.js';
import { logger } from '../logger.js';

/**
 * The SSRF guard. Non-admins may only reach public addresses; the admin may
 * reach the LAN. Every case here is refused for a user and allowed for the
 * admin, and refusals are EgressBlockedError with the generic message.
 */

// A local server standing in for a LAN service (and, rewired below, for a
// "public" store that redirects).
let server: http.Server;
let port = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/secret') {
      res.end('lan secret');
    } else if (req.url?.startsWith('/redirect?to=')) {
      res.writeHead(302, { location: decodeURIComponent(req.url.slice('/redirect?to='.length)) });
      res.end();
    } else {
      res.end('ok');
    }
  });
  // TODO(debt): bound on '::' but fetched at 127.0.0.1, so on macOS another
  // process listening on 127.0.0.1 at the same port can answer instead (the
  // supertest case vitest.setup.ts fixes). Listen on '127.0.0.1' once the
  // tests that need an IPv6 fixture are split out.
  await new Promise<void>(r => server.listen(0, '::', () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
afterEach(() => vi.restoreAllMocks());

/**
 * Fake DNS: these names resolve as given; anything else as normal. The
 * egress lookup calls dns.lookup at request time, so this is what it sees.
 */
function fakeDns(table: Record<string, string>): void {
  const real = dns.lookup;
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, opts: unknown, cb: (...a: unknown[]) => void) => {
    const ip = table[host];
    if (!ip) return (real as (...a: unknown[]) => void)(host, opts, cb);
    const family = ip.includes(':') ? 6 : 4;
    const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all;
    return all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family);
  }) as typeof dns.lookup);
}

/**
 * A "public" host for redirect tests: its DNS answer (a public address)
 * passes the check, and the socket is then pointed at the local server, as
 * if the public store were serving it. Only this host is rewired.
 */
function fakePublicStore(host: string): void {
  fakeDns({ [host]: '93.184.216.34' });
  const proto = http.Agent.prototype as unknown as { createConnection: (o: Record<string, unknown>, cb?: unknown) => unknown };
  const original = proto.createConnection;
  vi.spyOn(proto, 'createConnection').mockImplementation(function (this: unknown, opts: Record<string, unknown>, cb?: unknown) {
    if (opts.host !== host) return original.call(this, opts, cb);
    const checked = opts.lookup as (h: string, o: object, c: (...a: unknown[]) => void) => void;
    const lookup = (h: string, o: object, c: (...a: unknown[]) => void) =>
      checked(h, o, (err: unknown, address: unknown, family: unknown) => {
        if (err) return c(err);
        // The check passed on the public answer; connect locally instead.
        if (Array.isArray(address)) return c(null, [{ address: '127.0.0.1', family: 4 }]);
        return c(null, '127.0.0.1', 4);
      });
    return original.call(this, { ...opts, lookup }, cb);
  });
}

const refused = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(EgressBlockedError);

describe('blockedReason', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['192.168.1.1', 'private'],
    ['169.254.169.254', 'link-local'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['0.0.0.0', 'this network'],
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fd00::1', 'unique-local'],
    ['fe80::1', 'link-local'],
    // IPv4-mapped: BlockList matches these against the IPv4 ranges.
    ['::ffff:192.168.1.1', 'private'],
    ['::ffff:7f00:1', 'loopback'],
    // IPv4-compatible, NAT64 and 6to4 carry an IPv4 address too.
    ['::a9fe:a9fe', 'link-local (in IPv6)'],
    ['64:ff9b::a9fe:a9fe', 'link-local (in IPv6)'],
    ['2002:c0a8:0101::1', 'private (in IPv6)'],
  ])('%s is %s', (ip, reason) => {
    expect(blockedReason(ip)).toBe(reason);
  });

  it.each(['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('%s is public', ip => {
    expect(blockedReason(ip)).toBeNull();
  });
});

describe('egressFetch: the required targets', () => {
  // Literal addresses never reach a socket for a user.
  it.each([
    'http://127.0.0.1/',
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:192.168.1.1]/',
    'http://[::ffff:127.0.0.1]/',
  ])('refuses %s for a user', async url => {
    await refused(egressFetch(url, {}, PUBLIC_ONLY));
  });

  it.each([
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:192.168.1.1]/',
  ])('allows %s for the admin (the policy lets it through)', async url => {
    await expect(assertAllowedUrl(url, ADMIN_POLICY)).resolves.toBeUndefined();
  });

  it('the admin reaches a loopback service, IPv4 and IPv6', async () => {
    const v4 = await egressFetch(`http://127.0.0.1:${port}/secret`, {}, ADMIN_POLICY);
    expect(await v4.text()).toBe('lan secret');
    const v6 = await egressFetch(`http://[::1]:${port}/secret`, {}, ADMIN_POLICY);
    expect(await v6.text()).toBe('lan secret');
  });

  it('a user is refused the same service', async () => {
    await refused(egressFetch(`http://127.0.0.1:${port}/secret`, {}, PUBLIC_ONLY));
    await refused(egressFetch(`http://[::1]:${port}/secret`, {}, PUBLIC_ONLY));
  });

  it('refuses a hostname that resolves to a private address, after resolving it', async () => {
    fakeDns({ 'nas.example.test': '127.0.0.1' });
    await refused(egressFetch(`http://nas.example.test:${port}/secret`, {}, PUBLIC_ONLY));
    const res = await egressFetch(`http://nas.example.test:${port}/secret`, {}, ADMIN_POLICY);
    expect(await res.text()).toBe('lan secret');
  });

  it('refuses a host if ANY of its addresses is private (no round-robin slip)', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (...a: unknown[]) => void) =>
      cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }])) as typeof dns.lookup);
    await refused(egressFetch('http://mixed.example.test/', {}, PUBLIC_ONLY));
  });

  it('refuses a public URL that redirects to a private address, for a user', async () => {
    fakePublicStore('store.example.test');
    const to = encodeURIComponent(`http://127.0.0.1:${port}/secret`);
    const err = await egressFetch(`http://store.example.test:${port}/redirect?to=${to}`, {}, PUBLIC_ONLY)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EgressBlockedError);
    expect((err as Error).message).toBe(NOT_ALLOWED);
  });

  it('refuses a redirect to a hostname that resolves private', async () => {
    fakePublicStore('store.example.test');
    const realLookup = vi.mocked(dns.lookup).getMockImplementation()!;
    vi.mocked(dns.lookup).mockImplementation(((h: string, o: unknown, cb: (...a: unknown[]) => void) =>
      h === 'nas.example.test'
        ? cb(null, [{ address: '192.168.1.20', family: 4 }])
        : (realLookup as (...a: unknown[]) => void)(h, o, cb)) as typeof dns.lookup);
    const to = encodeURIComponent(`http://nas.example.test:${port}/secret`);
    await refused(egressFetch(`http://store.example.test:${port}/redirect?to=${to}`, {}, PUBLIC_ONLY));
  });

  it('the public hop itself is fine for a user (the fixture is sound)', async () => {
    fakePublicStore('store.example.test');
    const res = await egressFetch(`http://store.example.test:${port}/`, {}, PUBLIC_ONLY);
    expect(await res.text()).toBe('ok');
  });

  it('follows the same redirect to the LAN for the admin', async () => {
    const to = encodeURIComponent(`http://127.0.0.1:${port}/secret`);
    const res = await egressFetch(`http://[::1]:${port}/redirect?to=${to}`, {}, ADMIN_POLICY);
    expect(await res.text()).toBe('lan secret');
    expect(res.url).toBe(`http://127.0.0.1:${port}/secret`);
  });

  it('refuses non-http(s) schemes for everyone, also as a redirect target', async () => {
    await refused(egressFetch('file:///etc/passwd', {}, ADMIN_POLICY));
    await refused(assertAllowedUrl('file:///etc/passwd', ADMIN_POLICY));
    await refused(assertAllowedUrl('gopher://example.test/', PUBLIC_ONLY));
    const to = encodeURIComponent('file:///etc/passwd');
    await refused(egressFetch(`http://127.0.0.1:${port}/redirect?to=${to}`, {}, ADMIN_POLICY));
  });

  it('keeps nothing from a redirect to an odd scheme (errors are logged by the notifiers)', async () => {
    const to = encodeURIComponent('abc://T0k3nS3cr3t/path');
    const err = await egressFetch(`http://127.0.0.1:${port}/redirect?to=${to}`, {}, ADMIN_POLICY).catch(e => e);
    expect(err).toMatchObject({ host: '', address: '', reason: NOT_HTTP });
    expect(JSON.stringify({ ...err, message: err.message })).not.toMatch(/T0k3n/i);
  });

  it('drops credentials on a cross-origin redirect', async () => {
    const seen: (string | undefined)[] = [];
    const other = http.createServer((req, res) => { seen.push(req.headers.authorization); res.end('x'); });
    await new Promise<void>(r => other.listen(0, '127.0.0.1', () => r()));
    const otherPort = (other.address() as AddressInfo).port;
    try {
      const to = encodeURIComponent(`http://127.0.0.1:${otherPort}/`);
      await egressFetch(`http://127.0.0.1:${port}/redirect?to=${to}`, { headers: { Authorization: 'Bearer t' } }, ADMIN_POLICY);
      expect(seen).toEqual([undefined]);
    } finally {
      await new Promise<void>(r => other.close(() => r()));
    }
  });
});

describe('egressFetch never hangs on a misbehaving server', () => {
  it('a gzip body cut off mid-stream fails the request instead of waiting forever', async () => {
    const cut = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': '1000' });
      res.write(zlib.gzipSync(Buffer.alloc(5000, 'a')).subarray(0, 20));
      setTimeout(() => res.socket?.destroy(), 20);
    });
    await new Promise<void>(r => cut.listen(0, '127.0.0.1', () => r()));
    const p = (cut.address() as AddressInfo).port;
    try {
      const outcome = await Promise.race([
        egressFetch(`http://127.0.0.1:${p}/`, {}, ADMIN_POLICY).then(() => 'resolved', () => 'rejected'),
        new Promise(r => setTimeout(() => r('hung'), 3000)),
      ]);
      expect(outcome).toBe('rejected');
    } finally {
      await new Promise<void>(r => cut.close(() => r()));
    }
  });

  it('an abort mid-body ends the request', async () => {
    const slow = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.write(zlib.gzipSync(Buffer.alloc(5000, 'a')).subarray(0, 20)); // and never more
    });
    await new Promise<void>(r => slow.listen(0, '127.0.0.1', () => r()));
    const p = (slow.address() as AddressInfo).port;
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('caller gave up')), 100);
      await expect(egressFetch(`http://127.0.0.1:${p}/`, { signal: ac.signal }, ADMIN_POLICY)).rejects.toThrow('caller gave up');
    } finally {
      slow.closeAllConnections();
      await new Promise<void>(r => slow.close(() => r()));
    }
  });

  it.each([
    ['a 204', 204, {}],
    ['an empty 200', 200, { 'content-length': '0' }],
  ])('%s that names a content-encoding still succeeds (no bytes to decode)', async (_label, status, extra) => {
    const empty = http.createServer((_req, res) => {
      res.writeHead(status, { 'content-encoding': 'gzip', ...extra });
      res.end();
    });
    await new Promise<void>(r => empty.listen(0, '127.0.0.1', () => r()));
    const p = (empty.address() as AddressInfo).port;
    try {
      const res = await egressFetch(`http://127.0.0.1:${p}/`, { method: 'POST', body: 'x' }, ADMIN_POLICY);
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
    } finally {
      await new Promise<void>(r => empty.close(() => r()));
    }
  });

  it('a header value the request refuses (CR/LF) rejects and leaves no deadline timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const before = vi.getTimerCount();
      await expect(egressFetch(`http://127.0.0.1:${port}/`, { headers: { authorization: 'Bearer a\r\nx: y' } }, ADMIN_POLICY))
        .rejects.toThrow(/invalid character/i);
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a User-Agent (some webhook hosts refuse requests without one), and a caller can set its own', async () => {
    const seen: (string | undefined)[] = [];
    const ua = http.createServer((req, res) => { seen.push(req.headers['user-agent']); res.end('x'); });
    await new Promise<void>(r => ua.listen(0, '127.0.0.1', () => r()));
    const p = (ua.address() as AddressInfo).port;
    try {
      await egressFetch(`http://127.0.0.1:${p}/`, {}, ADMIN_POLICY);
      await egressFetch(`http://127.0.0.1:${p}/`, { headers: { 'User-Agent': 'Custom/1' } }, ADMIN_POLICY);
      expect(seen[0]).toMatch(/^PriceTracker/);
      expect(seen[1]).toBe('Custom/1');
    } finally {
      await new Promise<void>(r => ua.close(() => r()));
    }
  });
});

describe('assertAllowedUrl (saving a URL)', () => {
  it('refuses a private hostname for a user, allows it for the admin', async () => {
    fakeDns({ 'printer.lan.test': '192.168.1.50' });
    await refused(assertAllowedUrl('http://printer.lan.test/', PUBLIC_ONLY));
    await expect(assertAllowedUrl('http://printer.lan.test/', ADMIN_POLICY)).resolves.toBeUndefined();
  });

  it("doesn't refuse a name that doesn't resolve (the check reports that later)", async () => {
    await expect(assertAllowedUrl('https://no-such-host.invalid/', PUBLIC_ONLY)).resolves.toBeUndefined();
  });

  it('refuses something that is not a URL', async () => {
    await refused(assertAllowedUrl('not a url', ADMIN_POLICY));
  });

  it("keeps none of the raw text when it doesn't parse (callers log the error's host)", async () => {
    // Looks like a webhook URL with a token in it, but won't parse.
    const err = await assertAllowedUrl('https://hooks example.test/T0k3nS3cr3t', PUBLIC_ONLY).catch(e => e);
    expect(err).toBeInstanceOf(EgressBlockedError);
    expect(err).toMatchObject({ host: '', address: '', reason: 'not a URL' });
    expect(JSON.stringify({ ...err, message: err.message })).not.toMatch(/T0k3n|hooks/);
  });

  it.each([
    ['ftp://files.example.test/T0k3nS3cr3t', /T0k3n|files/],
    // `user:password` parses, with the user as its scheme.
    ['Sh4redUser:T0k3nS3cr3t', /T0k3n|Sh4r|sh4r/],
    ['abc://T0k3nS3cr3t/path', /T0k3n/i],
  ])('keeps nothing typed for a scheme that is not http(s): %s', async (raw, secret) => {
    const err = await assertAllowedUrl(raw, ADMIN_POLICY).catch(e => e);
    expect(err).toMatchObject({ host: '', address: '', reason: NOT_HTTP });
    expect(JSON.stringify({ ...err, message: err.message })).not.toMatch(secret);
  });

  it('still logs the host of a parsed http(s) URL it refuses, but not its path', async () => {
    const warn = vi.mocked(logger.warn);
    warn.mockClear();
    fakeDns({ 'printer.lan.test': '10.255.0.9' });
    const err = await assertAllowedUrl('http://printer.lan.test/T0k3nS3cr3t', PUBLIC_ONLY).catch(e => e);
    expect(err.host).toBe('printer.lan.test');
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/T0k3n/);
  });
});

describe('policy scope for notifications', () => {
  it('is public only outside any scope (fails closed)', () => {
    expect(currentEgressPolicy()).toBe(PUBLIC_ONLY);
  });

  it('carries the policy through awaits inside the scope, and not outside it', async () => {
    const inside = await withEgressPolicy(ADMIN_POLICY, async () => {
      await new Promise(r => setTimeout(r, 1));
      return currentEgressPolicy();
    });
    expect(inside).toBe(ADMIN_POLICY);
    expect(currentEgressPolicy()).toBe(PUBLIC_ONLY);
  });

  it('only the admin role gets the LAN', () => {
    expect(policyForRole('admin')).toBe(ADMIN_POLICY);
    expect(policyForRole('user')).toBe(PUBLIC_ONLY);
    expect(policyForRole(undefined)).toBe(PUBLIC_ONLY);
  });
});
