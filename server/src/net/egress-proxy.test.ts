import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import dns from 'dns';
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
import { gzipSync, gunzipSync } from 'zlib';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { startEgressProxy, forwardedTransferEncoding, REFUSED_HEADER, type EgressProxy, type EgressProxySession } from './egress-proxy.js';
import { EgressBlockedError } from './egress.js';
import { logger } from '../logger.js';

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
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(logger.warn).mockClear();
});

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

  /** A raw upstream that answers every request with this text, then closes. */
  /**
   * A raw upstream: answers every request with this text, then closes; or,
   * given a function, hands it the socket and the request it read.
   */
  async function rawUpstream(
    reply: string | ((sock: net.Socket, request: string) => void),
  ): Promise<{ port: number; close: () => Promise<void> }> {
    const sockets = new Set<net.Socket>();
    const server = net.createServer(sock => {
      sockets.add(sock);
      sock.on('error', () => {}); // the proxy may reset it; that's expected, not a test failure
      sock.once('data', d => (typeof reply === 'string' ? sock.end(reply) : reply(sock, d.toString('latin1'))));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    return {
      port: (server.address() as AddressInfo).port,
      close: () => new Promise<void>(r => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
    };
  }

  /** A plain-http request written raw to the proxy: everything that came back, and how it ended. */
  function rawViaProxy(request: string): Promise<{ got: string; ended: 'close' | 'error' | 'timeout' }> {
    return new Promise(resolve => {
      const sock = net.connect(proxyPort, '127.0.0.1');
      let got = '';
      let done = false;
      const finish = (ended: 'close' | 'error' | 'timeout') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.destroy();
        resolve({ got, ended });
      };
      const timer = setTimeout(() => finish('timeout'), 3000);
      sock.on('data', d => { got += d.toString('latin1'); });
      sock.on('error', () => finish('error'));
      sock.on('close', () => finish('close'));
      // latin1: one byte per character, so a test can send binary bytes.
      sock.on('connect', () => sock.write(request, 'latin1'));
    });
  }

  it.each([
    ['resets', (s: net.Socket) => s.resetAndDestroy()],
    ['sends a bad chunk', (s: net.Socket) => s.end('zz\r\n')],
  ])('cuts the reply, not ends it cleanly, when a chunked store %s mid-body', async (_name, cut) => {
    const up = await rawUpstream(sock => {
      sock.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n');
      setTimeout(() => cut(sock), 50);
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy(
        `GET http://odd.example.test:${up.port}/item HTTP/1.1\r\nHost: odd.example.test\r\nProxy-Authorization: ${auth(s)}\r\n\r\n`,
      );
      expect(r.got).toContain('hello'); // the part that came through
      // No terminating chunk: the browser sees an aborted response, not a complete page.
      expect(r.got).not.toMatch(/\r\n0\r\n\r\n$/);
      expect(r.ended).not.toBe('timeout');
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.objectContaining({ target: `odd.example.test:${up.port}` }),
        'egress proxy: request failed; closing it',
      );
      // Once, though the request and the reply both report the failure.
      await new Promise(r => setTimeout(r, 50));
      const forThis = vi.mocked(logger.warn).mock.calls
        .filter(c => (c[0] as { target?: string }).target === `odd.example.test:${up.port}`);
      expect(forThis).toHaveLength(1);
    } finally {
      s.end();
      await up.close();
    }
  });

  it('cuts the reply and logs it when a chunked store closes mid-body (FIN, no last chunk)', async () => {
    const up = await rawUpstream(sock => {
      sock.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n');
      setTimeout(() => sock.end(), 50);
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy(
        `GET http://odd.example.test:${up.port}/item HTTP/1.1\r\nHost: odd.example.test\r\nProxy-Authorization: ${auth(s)}\r\n\r\n`,
      );
      expect(r.got).toContain('hello');
      expect(r.got).not.toMatch(/\r\n0\r\n\r\n$/);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.objectContaining({ target: `odd.example.test:${up.port}` }),
        'egress proxy: request failed; closing it',
      );
    } finally {
      s.end();
      await up.close();
    }
  });

  it("a browser that gives up before the reply isn't logged as a failure, and the upstream is closed", async () => {
    let upstreamClosed!: Promise<void>;
    const up = await rawUpstream(sock => {
      upstreamClosed = new Promise(r => sock.once('close', () => r()));
      // Never answers.
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const sock = net.connect(proxyPort, '127.0.0.1');
      await new Promise<void>(r => sock.once('connect', () => r()));
      sock.write(`GET http://odd.example.test:${up.port}/item HTTP/1.1\r\nHost: odd.example.test\r\nProxy-Authorization: ${auth(s)}\r\n\r\n`);
      await vi.waitFor(() => expect(upstreamClosed).toBeDefined());
      sock.resetAndDestroy();
      await upstreamClosed;
      await new Promise(r => setTimeout(r, 50));
      expect(vi.mocked(logger.warn)).not.toHaveBeenCalledWith(
        expect.objectContaining({ target: `odd.example.test:${up.port}` }), expect.any(String),
      );
    } finally {
      s.end();
      await up.close();
    }
  });

  it('sends a chunked request body on chunked, a GET included', async () => {
    let seen = '';
    const up = await rawUpstream((sock, first) => {
      seen = first;
      sock.on('data', d => { seen += d.toString('latin1'); });
      setTimeout(() => sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'), 100);
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy([
        `GET http://odd.example.test:${up.port}/item HTTP/1.1`,
        'Host: odd.example.test',
        `Proxy-Authorization: ${auth(s)}`,
        'Transfer-Encoding: chunked',
        '', '4', 'abcd', '0', '', '',
      ].join('\r\n'));
      expect(r.got).toMatch(/^HTTP\/1\.1 200/);
      expect(seen.toLowerCase()).toContain('transfer-encoding: chunked');
      expect(seen).toContain('\r\n4\r\nabcd\r\n0\r\n\r\n');
    } finally {
      s.end();
      await up.close();
    }
  });

  it('keeps a coding before chunked (gzip, chunked): the body is still gzipped', async () => {
    let seen = '';
    const up = await rawUpstream((sock, first) => {
      seen = first;
      sock.on('data', d => { seen += d.toString('latin1'); });
      setTimeout(() => sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'), 100);
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    const gz = gzipSync(Buffer.from('made-up form body')).toString('latin1');
    try {
      const r = await rawViaProxy([
        `POST http://odd.example.test:${up.port}/item HTTP/1.1`,
        'Host: odd.example.test',
        `Proxy-Authorization: ${auth(s)}`,
        'Transfer-Encoding: gzip, chunked',
        '', gz.length.toString(16), gz, '0', '', '',
      ].join('\r\n'));
      expect(r.got).toMatch(/^HTTP\/1\.1 200/);
      expect(seen.toLowerCase()).toContain('transfer-encoding: gzip, chunked');
      const body = seen.slice(seen.indexOf('\r\n\r\n') + 4);
      const firstChunk = /^([0-9a-f]+)\r\n/i.exec(body)!;
      const bytes = Buffer.from(body.slice(firstChunk[0].length, firstChunk[0].length + parseInt(firstChunk[1], 16)), 'latin1');
      expect(gunzipSync(bytes).toString()).toBe('made-up form body');
    } finally {
      s.end();
      await up.close();
    }
  });

  it.each([
    ['chunked', 'chunked'],
    ['CHUNKED', 'chunked'],
    ['gzip, chunked', 'gzip, chunked'],
    ['gzip,chunked', 'gzip, chunked'],
    ['gzip , chunked', 'gzip, chunked'],
    [', chunked', 'chunked'],
    ['identity, chunked', 'chunked'],
    ['Deflate, GZIP, chunked', 'deflate, gzip, chunked'],
    ['x;p="a, chunked', null],
    ['gzip;q=1, chunked', null],
    ['gzip "x", chunked', null],
  ])('forwards Transfer-Encoding %j as %j (null: refused)', (sent, forwarded) => {
    expect(forwardedTransferEncoding(sent)).toBe(forwarded);
  });

  it.each([['x;p="a, chunked'], ['gzip;q=1, chunked']])(
    'refuses a request whose codings it would not pass on (%j) with a 400, and sends nothing upstream',
    async te => {
      let connected = false;
      const up = await rawUpstream(sock => { connected = true; sock.end(); });
      fakePublicHost('odd.example.test');
      const s = proxy.session();
      const warn = vi.spyOn(logger, 'warn');
      try {
        const r = await rawViaProxy([
          `POST http://odd.example.test:${up.port}/item HTTP/1.1`,
          'Host: odd.example.test',
          `Proxy-Authorization: ${auth(s)}`,
          `Transfer-Encoding: ${te}`,
          '', '4', 'abcd', '0', '', '',
        ].join('\r\n'));
        expect(r.got).toMatch(/^HTTP\/1\.1 400/);
        expect(connected).toBe(false);
        expect(warn.mock.calls.map(c => c[1])).toContain('egress proxy: refused a request with a Transfer-Encoding it does not pass on');
      } finally {
        warn.mockRestore();
        s.end();
        await up.close();
      }
    },
  );

  it('a reply coded gzip, chunked reaches the browser with its gzip coding, its body still gzipped', async () => {
    const gz = gzipSync(Buffer.from('made-up page text')).toString('latin1');
    const up = await rawUpstream(sock => {
      sock.end(Buffer.from([
        'HTTP/1.1 200 OK', 'Transfer-Encoding: gzip, chunked', 'Content-Type: text/html', '',
        gz.length.toString(16), gz, '0', '', '',
      ].join('\r\n'), 'latin1'));
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy(
        `GET http://odd.example.test:${up.port}/item HTTP/1.1\r\nHost: odd.example.test\r\nProxy-Authorization: ${auth(s)}\r\nConnection: close\r\n\r\n`,
      );
      const head = r.got.slice(0, r.got.indexOf('\r\n\r\n')).toLowerCase();
      expect(head).toMatch(/^http\/1\.1 200/);
      expect(head.match(/transfer-encoding: [^\r]*/g)).toEqual(['transfer-encoding: gzip, chunked']);
      // Unframe the chunks the proxy sent; what's left is the store's gzip.
      let body = r.got.slice(r.got.indexOf('\r\n\r\n') + 4);
      const parts: Buffer[] = [];
      for (;;) {
        const m = /^([0-9a-f]+)\r\n/i.exec(body)!;
        const n = parseInt(m[1], 16);
        if (n === 0) break;
        parts.push(Buffer.from(body.slice(m[0].length, m[0].length + n), 'latin1'));
        body = body.slice(m[0].length + n + 2);
      }
      expect(gunzipSync(Buffer.concat(parts)).toString()).toBe('made-up page text');
    } finally {
      s.end();
      await up.close();
    }
  });

  it('a plain chunked reply goes on as before: chunked once, no other coding', async () => {
    const up = await rawUpstream(sock => {
      sock.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n');
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy(
        `GET http://odd.example.test:${up.port}/item HTTP/1.1\r\nHost: odd.example.test\r\nProxy-Authorization: ${auth(s)}\r\nConnection: close\r\n\r\n`,
      );
      const head = r.got.slice(0, r.got.indexOf('\r\n\r\n')).toLowerCase();
      expect(head.match(/transfer-encoding: [^\r]*/g)).toEqual(['transfer-encoding: chunked']);
      expect(r.got).toContain('\r\n5\r\nhello\r\n0\r\n\r\n');
    } finally {
      s.end();
      await up.close();
    }
  });

  it('a reply whose codings are not a plain list is refused (502), not passed on as something else', async () => {
    const up = await rawUpstream(sock => {
      sock.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: x;p="a, chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n');
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy(
        `GET http://odd.example.test:${up.port}/item HTTP/1.1\r\nHost: odd.example.test\r\nProxy-Authorization: ${auth(s)}\r\nConnection: close\r\n\r\n`,
      );
      expect(r.got).not.toContain('hello');
      expect(r.got === '' || /^HTTP\/1\.1 502/.test(r.got)).toBe(true);
    } finally {
      s.end();
      await up.close();
    }
  });

  it('a request whose odd TE spelling Node accepts goes on as a plain list, still framed chunked', async () => {
    let seen = '';
    const up = await rawUpstream((sock, first) => {
      seen = first;
      sock.on('data', d => { seen += d.toString('latin1'); });
      setTimeout(() => sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'), 100);
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy([
        `POST http://odd.example.test:${up.port}/item HTTP/1.1`,
        'Host: odd.example.test',
        `Proxy-Authorization: ${auth(s)}`,
        'Transfer-Encoding: , identity , CHUNKED',
        '', '4', 'abcd', '0', '', '',
      ].join('\r\n'));
      expect(r.got).toMatch(/^HTTP\/1\.1 200/);
      expect(seen).toMatch(/\r\ntransfer-encoding: chunked\r\n/i);
      expect(seen).toContain('\r\n4\r\nabcd\r\n0\r\n\r\n');
    } finally {
      s.end();
      await up.close();
    }
  });

  it('drops hop-by-hop headers both ways, and any the Connection header names', async () => {
    let seen = '';
    const up = await rawUpstream((sock, request) => {
      seen = request;
      sock.end([
        'HTTP/1.1 200 OK',
        'Connection: close, X-Hop-Back',
        'X-Hop-Back: made-up-back',
        'Keep-Alive: made-up-keepalive',
        'Trailer: made-up-trailer',
        'Proxy-Authenticate: made-up-proxy',
        'X-Keep-Back: yes',
        'Content-Length: 2',
        '', 'ok',
      ].join('\r\n'));
    });
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      const r = await rawViaProxy([
        `GET http://odd.example.test:${up.port}/item HTTP/1.1`,
        'Host: odd.example.test',
        `Proxy-Authorization: ${auth(s)}`,
        'Proxy-Connection: keep-alive',
        'Connection: Keep-Alive, X-Hop',
        'Keep-Alive: timeout=5',
        'X-Hop: made-up-hop',
        'TE: trailers',
        'Upgrade: made-up-upgrade',
        'X-Keep: yes',
        '', '',
      ].join('\r\n'));
      const sent = seen.toLowerCase();
      expect(sent).toContain('x-keep: yes');
      for (const name of ['proxy-authorization', 'proxy-connection', 'keep-alive', 'x-hop', 'te:', 'upgrade']) {
        expect(sent).not.toContain(name);
      }
      const back = r.got.toLowerCase();
      expect(back).toMatch(/^http\/1\.1 200/);
      expect(back).toContain('x-keep-back: yes');
      for (const value of ['made-up-back', 'made-up-keepalive', 'made-up-trailer', 'made-up-proxy']) {
        expect(back).not.toContain(value);
      }
    } finally {
      s.end();
      await up.close();
    }
  });

  it('answers 502, not a hang, when a plain-http store switches protocols (101)', async () => {
    const up = await rawUpstream('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    fakePublicHost('odd.example.test');
    const s = proxy.session();
    try {
      expect((await viaProxy(`http://odd.example.test:${up.port}/item`, auth(s))).status).toBe(502);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        { target: `odd.example.test:${up.port}`, err: 'upstream switched protocols' },
        'egress proxy: request failed; answering 502',
      );
    } finally {
      s.end();
      await up.close();
    }
  });

  // 000 and 099 reach writeHead (Node's parser accepts them); 1000 is a parse
  // error upstream, kept as a control: it was a 502 before this fix too.
  it.each(['000', '099', '1000'])(
    'answers 502, not a crash, when a plain-http store replies with status %s, and keeps serving',
    async code => {
      const bad = await rawUpstream(`HTTP/1.1 ${code} X\r\nContent-Length: 0\r\n\r\n`);
      const badPort = bad.port;
      fakePublicHost('odd.example.test');
      const s = proxy.session();
      try {
        const res = await viaProxy(`http://odd.example.test:${badPort}/item`, auth(s));
        expect(res.status).toBe(502);
        if (code !== '1000') {
          // Caught by the status check (1000 is a parse error, a plain upstream failure).
          expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
            { target: `odd.example.test:${badPort}`, err: `upstream status ${Number(code)} is not 100–999` },
            'egress proxy: request failed; answering 502',
          );
        }
        // The proxy is still up for the next request (the same name, the good store's port).
        expect((await viaProxy(`http://odd.example.test:${targetPort}/`, auth(s))).status).toBe(200);
      } finally {
        s.end();
        await bad.close();
      }
    },
  );

  it('answers 502 when the plain-http handler fails after connecting', async () => {
    fakePublicHost('store.example.test');
    // Only the proxy's own upstream request (it passes createConnection) fails.
    const request = http.request;
    vi.spyOn(http, 'request').mockImplementation(((...args: unknown[]) => {
      if ((args[0] as { createConnection?: unknown }).createConnection) throw new Error('made-up request failure');
      return (request as (...a: unknown[]) => http.ClientRequest)(...args);
    }) as typeof http.request);
    const s = proxy.session();
    try {
      const res = await viaProxy(`http://store.example.test:${targetPort}/item?q=1`, auth(s));
      expect(res.status).toBe(502);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        { target: `store.example.test:${targetPort}`, err: 'made-up request failure' },
        'egress proxy: request failed; answering 502',
      );
    } finally {
      s.end();
    }
  });

  it('closes a tunnel, not the process, when the CONNECT handler fails after connecting', async () => {
    fakePublicHost('store.example.test');
    const upstreamClosed = new Promise<void>(resolve => {
      target.once('connection', sock => sock.once('close', () => resolve()));
    });
    const write = net.Socket.prototype.write;
    vi.spyOn(net.Socket.prototype, 'write').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      if (String(args[0]).startsWith('HTTP/1.1 200 Connection Established')) throw new Error('made-up write failure');
      return (write as (...a: unknown[]) => boolean).apply(this, args);
    } as typeof write);
    const s = proxy.session();
    try {
      const sock = net.connect(proxyPort, '127.0.0.1');
      await new Promise<void>(r => sock.once('connect', () => r()));
      const closed = new Promise<string>(resolve => {
        let got = '';
        sock.on('data', d => { got += d; });
        sock.on('close', () => resolve(got));
      });
      sock.write(`CONNECT store.example.test:${targetPort} HTTP/1.1\r\nHost: store.example.test\r\nProxy-Authorization: ${auth(s)}\r\n\r\n`);
      expect(await closed).toBe('');
      await upstreamClosed;
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        { target: `store.example.test:${targetPort}`, err: 'made-up write failure' },
        'egress proxy: tunnel failed; closing it',
      );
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
