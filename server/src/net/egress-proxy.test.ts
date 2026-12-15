import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import dns from 'dns';
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { startEgressProxy, REFUSED_HEADER, type EgressProxy, type EgressProxySession } from './egress-proxy.js';
import { EgressBlockedError } from './egress.js';

/**
 * The proxy every non-admin browser scrape goes through. Chromium speaks to
 * it with CONNECT (https) and absolute-form requests (plain http); these
 * tests speak the same protocol directly. The real-browser path is covered
 * by the PR's smoke run.
 */

let target: http.Server;
let targetPort = 0;
let proxy: EgressProxy;
let proxyPort = 0;

beforeAll(async () => {
  target = http.createServer((_req, res) => res.end('lan secret'));
  await new Promise<void>(r => target.listen(0, '127.0.0.1', () => r()));
  targetPort = (target.address() as AddressInfo).port;
  proxy = await startEgressProxy();
  proxyPort = Number(new URL(proxy.server).port);
});
afterAll(async () => {
  await proxy.close();
  await new Promise<void>(r => target.close(() => r()));
});
afterEach(() => vi.restoreAllMocks());

const auth = (s: Pick<EgressProxySession, 'username' | 'password'>) =>
  `Basic ${Buffer.from(`${s.username}:${s.password}`).toString('base64')}`;

/** Send a CONNECT; resolve with the proxy's status line (and the socket). */
function connect(hostPort: string, authorization?: string): Promise<{ status: string; sock: net.Socket }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () => {
      sock.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}\r\n`);
    });
    let buf = '';
    sock.on('data', d => {
      buf += d.toString();
      if (buf.includes('\r\n\r\n')) {
        sock.removeAllListeners('data');
        resolve({ status: buf.split('\r\n')[0], sock });
      }
    });
    sock.on('error', reject);
  });
}

/** A plain-http request through the proxy (absolute-form). */
function viaProxy(url: string, authorization?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      path: url,
      headers: { host: new URL(url).host, ...(authorization ? { 'proxy-authorization': authorization } : {}) },
      agent: false,
    }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Resolve this name to a public address, then connect to the local target instead. */
function fakePublicHost(host: string): void {
  const realLookup = dns.lookup;
  vi.spyOn(dns, 'lookup').mockImplementation(((h: string, o: unknown, cb: (...a: unknown[]) => void) =>
    h === host
      ? cb(null, [{ address: '93.184.216.34', family: 4 }])
      : (realLookup as (...a: unknown[]) => void)(h, o, cb)) as typeof dns.lookup);
  const original = net.connect;
  vi.spyOn(net, 'connect').mockImplementation(((...args: unknown[]) => {
    const opts = args[0] as { host?: string; lookup?: net.LookupFunction };
    if (typeof opts !== 'object' || opts.host !== host || !opts.lookup) {
      return (original as (...a: unknown[]) => net.Socket).apply(net, args);
    }
    const checked = opts.lookup;
    const lookup = ((h: string, o: object, c: (...a: unknown[]) => void) =>
      (checked as unknown as (h: string, o: object, c: (...a: unknown[]) => void) => void)(h, o, (err: unknown, address: unknown) => {
        if (err) return c(err);
        return Array.isArray(address) ? c(null, [{ address: '127.0.0.1', family: 4 }]) : c(null, '127.0.0.1', 4);
      })) as unknown as net.LookupFunction;
    return (original as (o: unknown) => net.Socket)({ ...opts, lookup });
  }) as typeof net.connect);
}

describe('egress proxy', () => {
  it('refuses a CONNECT to a loopback address and records the refusal for that context', async () => {
    const s = proxy.session();
    try {
      const { status, sock } = await connect(`127.0.0.1:${targetPort}`, auth(s));
      sock.destroy();
      expect(status).toMatch(/^HTTP\/1\.1 403/);
      expect(s.refused()).toBeInstanceOf(EgressBlockedError);
    } finally {
      s.end();
    }
  });

  it.each(['[::1]:443', '10.0.0.1:443', '192.168.1.1:443', '169.254.169.254:80', '[::ffff:192.168.1.1]:443'])(
    'refuses a CONNECT to %s',
    async hostPort => {
      const s = proxy.session();
      try {
        const { status, sock } = await connect(hostPort, auth(s));
        sock.destroy();
        expect(status).toMatch(/^HTTP\/1\.1 403/);
      } finally {
        s.end();
      }
    },
  );

  it('refuses a name that resolves to a private address', async () => {
    const realLookup = dns.lookup;
    vi.spyOn(dns, 'lookup').mockImplementation(((h: string, o: unknown, cb: (...a: unknown[]) => void) =>
      h === 'nas.example.test'
        ? cb(null, [{ address: '127.0.0.1', family: 4 }])
        : (realLookup as (...a: unknown[]) => void)(h, o, cb)) as typeof dns.lookup);
    const s = proxy.session();
    try {
      const { status, sock } = await connect(`nas.example.test:${targetPort}`, auth(s));
      sock.destroy();
      expect(status).toMatch(/^HTTP\/1\.1 403/);
      expect(s.refused()?.address).toBe('127.0.0.1');
    } finally {
      s.end();
    }
  });

  it('refuses a plain-http request to a private address, marked as its own refusal', async () => {
    const s = proxy.session();
    try {
      const res = await viaProxy(`http://127.0.0.1:${targetPort}/secret`, auth(s));
      expect(res.status).toBe(403);
      expect(res.headers[REFUSED_HEADER]).toBe('1');
      expect(res.body).not.toContain('lan secret');
      expect(s.refused()).toBeInstanceOf(EgressBlockedError);
    } finally {
      s.end();
    }
  });

  it('tunnels to a public address (CONNECT) and forwards plain http', async () => {
    fakePublicHost('store.example.test');
    const s = proxy.session();
    try {
      const { status, sock } = await connect(`store.example.test:${targetPort}`, auth(s));
      expect(status).toMatch(/^HTTP\/1\.1 200/);
      const body = await new Promise<string>(resolve => {
        let b = '';
        sock.on('data', d => { b += d; });
        sock.on('end', () => resolve(b));
        sock.write('GET / HTTP/1.1\r\nHost: store.example.test\r\nConnection: close\r\n\r\n');
      });
      expect(body).toContain('lan secret'); // the stand-in "public" store answered
      const res = await viaProxy(`http://store.example.test:${targetPort}/`, auth(s));
      expect(res.status).toBe(200);
      expect(s.refused()).toBeNull();
    } finally {
      s.end();
    }
  });

  it('requires the credentials of a live session', async () => {
    const none = await connect(`127.0.0.1:${targetPort}`);
    none.sock.destroy();
    expect(none.status).toMatch(/^HTTP\/1\.1 407/);

    const s = proxy.session();
    const wrong = await connect(`127.0.0.1:${targetPort}`, auth({ username: s.username, password: 'nope' }));
    wrong.sock.destroy();
    expect(wrong.status).toMatch(/^HTTP\/1\.1 407/);

    s.end();
    const ended = await connect(`127.0.0.1:${targetPort}`, auth(s));
    ended.sock.destroy();
    expect(ended.status).toMatch(/^HTTP\/1\.1 407/);

    expect((await viaProxy(`http://127.0.0.1:${targetPort}/secret`)).status).toBe(407);
  });

  it('closes the upstream socket when the browser resets a tunnel', async () => {
    fakePublicHost('store.example.test');
    const upstreamClosed = new Promise<void>(resolve => {
      target.once('connection', sock => sock.once('close', () => resolve()));
    });
    const s = proxy.session();
    try {
      const { status, sock } = await connect(`store.example.test:${targetPort}`, auth(s));
      expect(status).toMatch(/^HTTP\/1\.1 200/);
      // An RST, not a clean FIN: pipe() would forward an end, not an error.
      sock.resetAndDestroy();
      const closed = await Promise.race([upstreamClosed.then(() => true), new Promise(r => setTimeout(() => r(false), 2000))]);
      expect(closed).toBe(true);
    } finally {
      s.end();
    }
  });

  it("keeps each context's refusals to itself", async () => {
    const a = proxy.session();
    const b = proxy.session();
    try {
      (await connect(`127.0.0.1:${targetPort}`, auth(a))).sock.destroy();
      expect(a.refused()).toBeInstanceOf(EgressBlockedError);
      expect(b.refused()).toBeNull();
    } finally {
      a.end();
      b.end();
    }
  });
});
