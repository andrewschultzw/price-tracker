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
import { finished, pipeline } from 'stream';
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

/** A status res.writeHead accepts: it throws on anything outside 100–999. */
function isForwardableStatus(status: number | undefined): status is number {
  return Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 999;
}

/**
 * Hop-by-hop headers (RFC 9110 §7.6.1): they describe one connection, so a
 * proxy drops them instead of passing them on, in both directions. Also any
 * proxy-* header, and any header the Connection header names.
 */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function isHopByHop(name: string, connection: string | string[] | undefined): boolean {
  const lower = name.toLowerCase();
  if (HOP_BY_HOP.has(lower) || lower.startsWith('proxy-')) return true;
  const listed = (Array.isArray(connection) ? connection.join(',') : connection ?? '').toLowerCase();
  return listed.split(',').some(token => token.trim() === lower);
}

/** The request headers to send on: the hop-by-hop ones dropped. */
function endToEndHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !isHopByHop(name, headers.connection)));
}

/** An HTTP token (RFC 9110 §5.6.2): a coding name with no parameters or quotes. */
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

/**
 * A request's Transfer-Encoding as sent on: rebuilt, not copied, so the
 * store sees a plain list ending in chunked and frames the body as Node's
 * client does. Codings are lower-cased and trimmed, empty and `identity`
 * ones dropped, and it ends in exactly one `chunked` (Node takes a request
 * only when chunked comes last, and once). Null, to refuse the request,
 * when a coding isn't a plain token: one with parameters or quotes
 * (`x;p="a, chunked`) could be read by the store as not chunked at all.
 */
export function forwardedTransferEncoding(value: string): string | null {
  const codings = value.split(',').map(c => c.trim().toLowerCase()).filter(c => c !== '' && c !== 'identity');
  if (!codings.every(c => TOKEN.test(c))) return null;
  const before = codings.filter(c => c !== 'chunked');
  return [...before, 'chunked'].join(', ');
}

/** A reply's raw headers (name, value pairs) to send back: the hop-by-hop ones dropped. */
function endToEndRawHeaders(raw: string[], connection: string | string[] | undefined): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (!isHopByHop(raw[i], connection)) out.push(raw[i], raw[i + 1]);
  }
  return out;
}

/** An error's message, or the thrown value as text. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The host (and port) of a request target, for logs: never its path or query. */
function hostOf(url: string | undefined): string | null {
  try {
    return new URL(url ?? '').host || null;
  } catch {
    return null;
  }
}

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
      logger.info({ target: where, err: errorText(err) }, 'egress proxy: could not connect');
    }
  };

  /**
   * A plain-http exchange that failed in the proxy itself: log it, then
   * answer 502, or cut the connection if the reply had already started.
   * Answering never throws, so a bad page can't take the process down.
   */
  const failExchange = (res: http.ServerResponse, where: string | null, err: unknown) => {
    const answer = res.headersSent ? 'closing it' : 'answering 502';
    // Node's parse errors carry an HPE_* code ("upstream sent bad HTTP").
    const code = (err as { code?: unknown } | null)?.code;
    logger.warn(
      { target: where, err: errorText(err), ...(typeof code === 'string' ? { code } : {}) },
      `egress proxy: request failed; ${answer}`,
    );
    try {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(502);
        res.end();
      }
    } catch {
      res.destroy();
    }
  };

  // The handlers are async, and nothing awaits them: each catches its own
  // errors, so none can become an unhandled rejection (which exits the process).
  const server = http.createServer((req, res) => {
    forwardPlainHttp(req, res).catch(err => failExchange(res, hostOf(req.url), err));
  });

  /** Plain http, absolute-form: GET http://host/path */
  async function forwardPlainHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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
    // Checked before connecting: a request whose codings this proxy won't
    // pass on (see forwardedTransferEncoding) is refused, not sent.
    const rawTe = req.headers['transfer-encoding'];
    const te = rawTe === undefined ? undefined : forwardedTransferEncoding(rawTe);
    if (te === null) {
      logger.warn({ target: target.host }, 'egress proxy: refused a request with a Transfer-Encoding it does not pass on');
      res.writeHead(400, { Connection: 'close' });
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
    // An exchange fails once: several sides can report the same failure.
    // If the browser left first, its going is the cause, not a fault.
    let failed = false;
    let browserGone = false;
    res.on('close', () => {
      upstream.destroy();
      if (!failed && !res.writableFinished) browserGone = true;
    });
    const fail = (err: unknown) => {
      if (failed) return;
      failed = true;
      if (browserGone) {
        logger.debug({ target: target.host, err: errorText(err) }, 'egress proxy: the browser gave up; upstream closed');
        return;
      }
      failExchange(res, target.host, err);
    };
    const headers = endToEndHeaders(req.headers);
    // Transfer-Encoding is per hop, but a body that came chunked must go on
    // chunked: for a GET or DELETE Node wouldn't frame it otherwise. Node
    // takes off the chunked framing only (it accepts a request only when
    // chunked is the last coding), so any coding before it (`gzip, chunked`)
    // is still on the bytes and goes on, rebuilt as a plain list (checked
    // above).
    if (te) headers['transfer-encoding'] = te;
    const out = http.request({
      method: req.method,
      path: `${target.pathname}${target.search}`,
      // Proxy-Authorization (this proxy's own credentials) is among those dropped.
      headers,
      createConnection: () => upstream,
    }, upstreamRes => {
      // Runs outside the handler's promise, so it guards itself.
      try {
        const status = upstreamRes.statusCode;
        if (!isForwardableStatus(status)) {
          // Node's parser accepts 000–099, but writeHead throws on them.
          upstreamRes.resume();
          upstream.destroy();
          fail(new Error(`upstream status ${String(status)} is not 100–999`));
          return;
        }
        const replyHeaders = endToEndRawHeaders(upstreamRes.rawHeaders, upstreamRes.headers.connection);
        // As for requests: Node takes off the chunked framing only, so a
        // coding before it (`gzip, chunked`) is still on the bytes. Dropping
        // the header would hand the browser gzip it doesn't know about, so
        // the codings go back, rebuilt, ending in chunked (Node frames the
        // reply chunked when the header ends so; for a plain chunked reply
        // that is what it sent anyway). A list that isn't plain tokens is refused.
        const replyTe = upstreamRes.headers['transfer-encoding'];
        if (typeof replyTe === 'string') {
          const te = forwardedTransferEncoding(replyTe);
          if (te === null) {
            upstreamRes.resume();
            upstream.destroy();
            fail(new Error('upstream Transfer-Encoding is not a plain list of codings'));
            return;
          }
          replyHeaders.push('Transfer-Encoding', te);
        }
        res.writeHead(status, replyHeaders);
        // A body cut short (a reset, or the upstream closing mid-body) is a
        // failure too, and fail cuts the browser's reply. Not pipeline: it
        // would destroy the reply itself first, which reads as the browser
        // leaving. If the browser does leave, its 'close' ends the upstream.
        upstreamRes.pipe(res);
        finished(upstreamRes, err => {
          if (err) fail(err);
        });
      } catch (err) {
        upstream.destroy();
        fail(err);
      }
    });
    // The upstream failed after the connection was made: it reset, or sent
    // something the parser refused (a bad chunk, a bad header). If the reply
    // had started, failExchange cuts it, so the browser sees an aborted
    // response rather than a complete page with its end missing.
    out.on('error', fail);
    // A 101 reply: with no 'upgrade' listener Node drops the socket without an
    // 'error' or a response, which would leave the browser waiting forever.
    out.on('upgrade', (_upgradeRes, sock) => {
      sock.destroy();
      upstream.destroy();
      fail(new Error('upstream switched protocols'));
    });
    req.pipe(out);
  }

  // https and websockets: CONNECT host:port, then a raw tunnel.
  server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    tunnel(req, client, head).catch(err => {
      logger.warn({ target: hostOf(`http://${req.url ?? ''}`), err: errorText(err) }, 'egress proxy: tunnel failed; closing it');
      client.destroy();
    });
  });

  async function tunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> {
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
    try {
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
    } catch (err) {
      upstream.destroy();
      throw err;
    }
  }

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
