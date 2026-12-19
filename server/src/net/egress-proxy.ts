/**
 * An in-process forward proxy for browser scrapes of non-admin trackers.
 * Chromium sends every connection of such a context here (CONNECT for
 * https and websockets, absolute-form requests for plain http, loopback
 * included: Playwright passes <-loopback>), so each navigation, redirect
 * hop and subresource is resolved and checked by egress.ts and connected to
 * the checked address. TLS stays end to end between Chromium and the site,
 * so the browser looks the same to the store as before.
 *
 * Listens on 127.0.0.1 only, on a random port, and only accepts requests
 * that carry this process's secret token, so nothing else on the host can
 * use it as an open proxy.
 */
import http from 'http';
import net from 'net';
import { randomBytes } from 'crypto';
import { pipeline } from 'stream';
import { logger } from '../logger.js';
import { EgressBlockedError, PUBLIC_ONLY, checkLiteralHost, checkedLookup } from './egress.js';

/** One browser context's use of the proxy: its credentials, and what was refused. */
export interface EgressProxySession {
  server: string;
  username: string;
  password: string;
  /** The first connection the proxy refused for this context, if any. */
  refused(): EgressBlockedError | null;
  /** Forget the session (its credentials stop working). */
  end(): void;
}

export interface EgressProxy {
  server: string;
  session(): EgressProxySession;
  close(): Promise<void>;
}

/** Header on the proxy's own refusal of a plain-http request. */
export const REFUSED_HEADER = 'x-egress-refused';

let started: Promise<EgressProxy> | null = null;

/** The proxy for public-only browser contexts (started on first use). */
export function getEgressProxy(): Promise<EgressProxy> {
  started ??= startEgressProxy().catch(err => {
    started = null;
    throw err;
  });
  return started;
}

/** Tests only. */
export async function _stopEgressProxyForTests(): Promise<void> {
  const p = started;
  started = null;
  if (p) await (await p).close();
}

const CONNECT_TIMEOUT_MS = 15_000;

function splitHostPort(target: string, defaultPort: number): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(target) ?? /^([^:]+):(\d+)$/.exec(target);
  if (m) return { host: m[1], port: Number(m[2]) };
  if (/^[^:]+$/.test(target)) return { host: target, port: defaultPort };
  return null;
}

/** Open a TCP connection to host:port, only to an address the policy allows. */
function checkedConnect(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    try {
      checkLiteralHost(host, PUBLIC_ONLY);
    } catch (err) {
      return reject(err);
    }
    const sock = net.connect({ host, port, lookup: checkedLookup(PUBLIC_ONLY), timeout: CONNECT_TIMEOUT_MS });
    sock.once('connect', () => { sock.setTimeout(0); resolve(sock); });
    sock.once('timeout', () => sock.destroy(new Error(`connect to ${host}:${port} timed out`)));
    sock.once('error', reject);
  });
}

export async function startEgressProxy(): Promise<EgressProxy> {
  // Each context gets its own username (so its refusals can be told apart);
  // all share this process's secret password.
  const password = randomBytes(24).toString('hex');
  const sessions = new Map<string, { refused: EgressBlockedError | null }>();
  const sessionOf = (req: http.IncomingMessage) => {
    const auth = req.headers['proxy-authorization'];
    if (typeof auth !== 'string' || !auth.startsWith('Basic ')) return null;
    const decoded = Buffer.from(auth.slice(6), 'base64').toString();
    const colon = decoded.indexOf(':');
    if (colon < 0 || decoded.slice(colon + 1) !== password) return null;
    return sessions.get(decoded.slice(0, colon)) ?? null;
  };

  const refuse = (session: { refused: EgressBlockedError | null }, where: string, err: unknown) => {
    if (err instanceof EgressBlockedError) {
      session.refused ??= err;
    } else {
      logger.info({ target: where, err: (err as Error).message }, 'egress proxy: could not connect');
    }
  };

  // TODO(debt): this handler and the 'connect' one below are async and not
  // Express routes, so asyncRoute doesn't cover them; a throw after an await
  // is an unhandled rejection, and the crash handler exits. See tasks/todo.md.
  const server = http.createServer(async (req, res) => {
    // Plain http, absolute-form: GET http://host/path
    const session = sessionOf(req);
    if (!session) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="scrape"' });
      res.end();
      return;
    }
    let target: URL;
    try {
      target = new URL(req.url ?? '');
      if (target.protocol !== 'http:') throw new Error('not http');
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    let upstream: net.Socket;
    try {
      upstream = await checkedConnect(target.hostname.replace(/^\[|\]$/g, ''), Number(target.port || 80));
    } catch (err) {
      refuse(session, target.host, err);
      res.writeHead(err instanceof EgressBlockedError ? 403 : 502, err instanceof EgressBlockedError ? { [REFUSED_HEADER]: '1' } : {});
      res.end();
      return;
    }
    // The browser may have given up while we connected; and whenever this
    // exchange ends, the upstream socket goes with it.
    if (res.destroyed) {
      upstream.destroy();
      return;
    }
    res.on('close', () => upstream.destroy());
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const out = http.request({
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
      createConnection: () => upstream,
    }, upstreamRes => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.rawHeaders);
      pipeline(upstreamRes, res, () => upstream.destroy());
    });
    out.on('error', err => {
      refuse(session, target.host, err);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(out);
  });

  // https and websockets: CONNECT host:port, then a raw tunnel.
  server.on('connect', async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    const session = sessionOf(req);
    if (!session) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="scrape"\r\n\r\n');
      return;
    }
    const hp = splitHostPort(req.url ?? '', 443);
    if (!hp) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    let upstream: net.Socket;
    try {
      upstream = await checkedConnect(hp.host, hp.port);
    } catch (err) {
      refuse(session, `${hp.host}:${hp.port}`, err);
      client.end(`HTTP/1.1 ${err instanceof EgressBlockedError ? '403 Forbidden' : '502 Bad Gateway'}\r\n\r\n`);
      return;
    }
    // The browser may have given up while we connected.
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    // Either side closing or failing tears down both.
    pipeline(client, upstream, client, () => {
      client.destroy();
      upstream.destroy();
    });
  });

  server.on('clientError', (_err, sock) => sock.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;
  logger.info({ port }, 'egress proxy: listening for public-only browser scrapes');
  const proxyServer = `http://127.0.0.1:${port}`;
  return {
    server: proxyServer,
    session(): EgressProxySession {
      const username = `ctx-${randomBytes(9).toString('hex')}`;
      const state = { refused: null as EgressBlockedError | null };
      sessions.set(username, state);
      return {
        server: proxyServer,
        username,
        password,
        refused: () => state.refused,
        end: () => { sessions.delete(username); },
      };
    },
    close: () => new Promise<void>(r => {
      server.close(() => r());
      server.closeAllConnections?.();
    }),
  };
}
