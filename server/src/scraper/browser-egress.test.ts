import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import net from 'net';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/**
 * A fake Chromium that records each context's options. Its navigation does
 * what Chromium does with a proxy: a CONNECT through it with the context's
 * credentials, failing the navigation if the proxy says no.
 */
const { contexts, nav } = vi.hoisted(() => ({
  contexts: [] as Record<string, unknown>[],
  nav: { status: 200, headers: {} as Record<string, string> },
}));
vi.mock('playwright', () => ({
  chromium: {
    launch: async () => ({
      isConnected: () => true,
      close: async () => {},
      newContext: async (opts: Record<string, unknown>) => {
        contexts.push(opts);
        const proxy = opts.proxy as { server: string; username: string; password: string } | undefined;
        const page = {
          setDefaultTimeout: () => {},
          route: async () => {},
          waitForTimeout: async () => {},
          content: async () => '<html><body>page</body></html>',
          url: () => 'https://made-up.example/',
          goto: async (url: string) => {
            if (proxy) {
              const status = await connectVia(proxy, new URL(url));
              if (!status.includes(' 200 ')) throw new Error(`page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at ${url}`);
            }
            return { status: () => nav.status, headers: () => nav.headers, url: () => url, text: async () => '' };
          },
        };
        return { newPage: async () => page, close: async () => {} };
      },
    }),
  },
}));

async function connectVia(proxy: { server: string; username: string; password: string }, url: URL): Promise<string> {
  const p = new URL(proxy.server);
  const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
  const target = `${url.hostname}:${url.port || 443}`;
  return new Promise((resolve, reject) => {
    const s = net.connect(Number(p.port), p.hostname, () =>
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`));
    s.once('data', d => { s.destroy(); resolve(d.toString().split('\r\n')[0]); });
    s.on('error', reject);
  });
}

import { fetchPageContent } from './browser.js';
import { ADMIN_POLICY, EgressBlockedError, PUBLIC_ONLY } from '../net/egress.js';
import { REFUSED_HEADER, _stopEgressProxyForTests } from '../net/egress-proxy.js';

afterAll(() => _stopEgressProxyForTests());
beforeEach(() => {
  contexts.length = 0;
  nav.status = 200;
  nav.headers = {};
});

describe('browser contexts and the egress proxy', () => {
  it('a public-only context goes through the local egress proxy; an admin context does not', async () => {
    await expect(fetchPageContent('http://127.0.0.1:9/', PUBLIC_ONLY)).rejects.toBeInstanceOf(EgressBlockedError);
    const proxy = contexts[0].proxy as { server: string; username: string } | undefined;
    expect(proxy?.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(contexts[0].serviceWorkers).toBe('block');

    await fetchPageContent('http://127.0.0.1:9/', ADMIN_POLICY);
    expect(contexts[1].proxy).toBeUndefined();
  });

  it('the default is public only', async () => {
    await expect(fetchPageContent('http://10.0.0.8/')).rejects.toBeInstanceOf(EgressBlockedError);
    expect(contexts[0].proxy).toBeDefined();
  });

  it('each context gets its own proxy identity', async () => {
    await fetchPageContent('http://127.0.0.1:9/').catch(() => {});
    await fetchPageContent('http://127.0.0.1:9/').catch(() => {});
    const [a, b] = contexts.map(c => (c.proxy as { username: string }).username);
    expect(a).not.toBe(b);
  });

  it("a refused navigation is the refusal, not a retryable network error", async () => {
    const err = await fetchPageContent('http://[::1]:9/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EgressBlockedError);
    expect((err as Error).message).toBe("That address isn't allowed.");
  });

  it("the proxy's own 403 for a plain-http hop is the refusal too", async () => {
    nav.status = 403;
    nav.headers = { [REFUSED_HEADER]: '1' };
    await expect(fetchPageContent('http://127.0.0.1:9/', ADMIN_POLICY)).rejects.toBeInstanceOf(EgressBlockedError);
  });
});
