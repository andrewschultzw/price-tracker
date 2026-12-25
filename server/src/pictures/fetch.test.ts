import dns from 'dns';
import http from 'http';
import https from 'https';
import type { AddressInfo } from 'net';
import { gzipSync } from 'zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EgressBlockedError, withEgressPolicy, ADMIN_POLICY } from '../net/egress.js';
import { fetchPicture, pictureAddress, PictureRefused } from './fetch.js';
import { PICTURE_LIMITS } from './limits.js';

// Made-up hosts only. The name lookup is a table, and an https request that
// has passed the real address check lands on a local server.
const PUBLIC = '93.184.216.34';
const APP = 'https://prices.home.example';
let server: http.Server;
let port = 0;
let answers: Record<string, (req: http.IncomingMessage, res: http.ServerResponse) => void>;
let seen: http.IncomingMessage[];
let names: Record<string, string[]>;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push(req);
    const answer = answers[`${req.headers.host}${req.url}`];
    if (answer) answer(req, res);
    else res.writeHead(404).end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));

beforeEach(() => {
  seen = [];
  answers = { 'cdn.shop.example/lamp.png': (_req, res) => res.end('the lamp') };
  names = { 'cdn.shop.example': [PUBLIC], 'cdn2.shop.example': [PUBLIC] };
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, _opts: unknown, cb: (...a: unknown[]) => void) => {
    const found = names[host];
    if (!found) cb(Object.assign(new Error(`no such host ${host}`), { code: 'ENOTFOUND' }));
    else cb(null, found.map(address => ({ address, family: address.includes(':') ? 6 : 4 })));
  }) as never);
  vi.spyOn(https, 'request').mockImplementation(((url: URL, opts: https.RequestOptions, cb: (res: http.IncomingMessage) => void) =>
    http.request(`http://${url.host}:${port}${url.pathname}${url.search}`, {
      ...opts,
      headers: { ...opts.headers, host: url.host },
      lookup: ((host: string, o: object, done: (...a: unknown[]) => void) =>
        opts.lookup!(host, { ...o, all: true } as never, ((err: Error | null) =>
          (err ? done(err) : done(null, [{ address: '127.0.0.1', family: 4 }]))) as never)) as never,
    }, cb)) as never);
});
afterEach(() => vi.restoreAllMocks());

const redirect = (to: string) => (_req: unknown, res: http.ServerResponse) => { res.writeHead(302, { location: to }).end(); };
const reasonOf = (address: string, base?: string, app = APP): string | null => {
  try {
    pictureAddress(address, base, app);
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(PictureRefused);
    return (err as Error).message;
  }
};

describe('which addresses are asked at all', () => {
  it.each([
    ['https://cdn.shop.example/a.png', null],
    ['https://cdn.shop.example:443/a.png', null],
    ['https://cdn.shop.example:8443/a.png', 'not the usual port'],
    ['http://cdn.shop.example:8080/a.png', 'not https'],
    ['https://dana:pw@cdn.shop.example/a.png', 'a name or password in the address'],
    ['ftp://cdn.shop.example/a.png', 'not https'],
    ['file:///etc/hosts', 'not https'],
    ['data:image/png;base64,AAAA', 'not https'],
    ['//no-scheme.example/a.png', 'not an address'],
    ['https://127.0.0.1/a.png', 'a bare IP address'],
    ['https://2130706433/a.png', 'a bare IP address'],
    ['https://0x7f.1/a.png', 'a bare IP address'],
    ['https://[::1]/a.png', 'a bare IP address'],
    [`https://${PUBLIC}/a.png`, 'a bare IP address'],
    ['https://localhost/a.png', 'not a full host name'],
    ['https://cdn.shop.example./a.png', 'not a full host name'],
    [`https://cdn.shop.example/${'a'.repeat(2048)}`, 'the address is too long'],
  ])('%s', (address, reason) => expect(reasonOf(address)).toBe(reason));

  it('a page\'s http address is asked over https, but a redirect may not lead to http', () => {
    expect(pictureAddress('http://cdn.shop.example/a.png', undefined, APP).href).toBe('https://cdn.shop.example/a.png');
    expect(reasonOf('http://cdn.shop.example/a.png', 'https://cdn.shop.example/')).toBe('not https');
  });

  it('never this site, nor anything else under its parent domain', () => {
    for (const host of ['prices.home.example', 'PRICES.home.example', 'home.example', 'cloud.home.example', 'a.b.home.example']) {
      expect(reasonOf(`https://${host}/a.png`)).toBe('our own site');
    }
    for (const host of ['nothome.example', 'home.example.shop.example']) expect(reasonOf(`https://${host}/a.png`)).toBeNull();
  });

  it('a parent of one label is everybody\'s: only the app\'s own host is refused', () => {
    expect(reasonOf('https://prices.example/a.png', undefined, 'https://prices.example')).toBe('our own site');
    expect(reasonOf('https://shop.example/a.png', undefined, 'https://prices.example')).toBeNull();
    expect(reasonOf('https://shop.example/a.png', undefined, 'http://192.0.2.7:3100')).toBeNull();
  });
});

const NOT_TAKEN = 'a site pictures are not taken from';

describe('sites pictures are not taken from', () => {
  it.each([
    'media-amazon.com', 'm.media-amazon.com', 'M.Media-Amazon.com', 'images-na.ssl-images-amazon.com', 'ecx.images-amazon.com',
    'www.amazon.com', 'amazon.co.uk', 'images.amazon.com.be', 'www.amazon.sa',
  ])('%s', host => {
    expect(reasonOf(`https://${host}/a.jpg`)).toBe(NOT_TAKEN);
    expect(reasonOf(`https://${host}/a.jpg`, 'https://cdn.shop.example/')).toBe(NOT_TAKEN);
  });

  it.each([
    'notamazon.com', 'my-media-amazon.com', 'media-amazon.com.shop.example', 'amazon.shop.example', 'www.amazon.com.shop.example',
    'media-amazon.shop.example', 'amazon-lamps.example',
  ])('but %s only looks like one', host => expect(reasonOf(`https://${host}/a.jpg`)).toBeNull());

  it('nor when another site leads there', async () => {
    for (const host of ['m.media-amazon.com', 'images-na.ssl-images-amazon.com', 'www.amazon.de']) {
      names[host] = [PUBLIC];
      answers[`${host}/a.jpg`] = (_req, res) => res.end('the lamp');
      answers['cdn.shop.example/moved'] = redirect(`https://${host}/a.jpg`);
      await expect(fetchPicture('https://cdn.shop.example/moved')).rejects.toThrow(NOT_TAKEN);
    }
    expect(seen.map(r => r.headers.host)).toEqual(['cdn.shop.example', 'cdn.shop.example', 'cdn.shop.example']);
  });
});

describe('fetching', () => {
  it('returns the bytes, and tells the store nothing about this site or its user', async () => {
    expect((await fetchPicture('https://cdn.shop.example/lamp.png')).toString()).toBe('the lamp');
    const { headers } = seen[0];
    expect(headers['user-agent']).toMatch(/^Mozilla\//);
    expect(headers).not.toHaveProperty('cookie');
    expect(headers).not.toHaveProperty('referer');
    expect(headers).not.toHaveProperty('authorization');
  });

  it.each(['10.0.0.5', '127.0.0.1', '192.168.1.20', '169.254.169.254', '100.64.0.1', '::1', 'fd00::5', '::ffff:10.0.0.5'])(
    'a name that leads to %s is refused, for an admin\'s item too', async address => {
      names['inside.shop.example'] = [address];
      await expect(withEgressPolicy(ADMIN_POLICY, () => fetchPicture('https://inside.shop.example/lamp.png'))).rejects.toBeInstanceOf(EgressBlockedError);
      expect(seen).toHaveLength(0);
    });

  it('so is one that leads to a public and a private address', async () => {
    names['both.shop.example'] = [PUBLIC, '10.0.0.5'];
    await expect(fetchPicture('https://both.shop.example/lamp.png')).rejects.toBeInstanceOf(EgressBlockedError);
    expect(seen).toHaveLength(0);
  });

  it('follows a redirect, and checks where it leads just the same', async () => {
    answers['cdn.shop.example/moved'] = redirect('https://cdn2.shop.example/new.png');
    answers['cdn2.shop.example/new.png'] = (_req, res) => res.end('the new lamp');
    expect((await fetchPicture('https://cdn.shop.example/moved')).toString()).toBe('the new lamp');

    names['inside.shop.example'] = ['10.0.0.5'];
    seen = [];
    for (const [to, error] of [
      ['https://inside.shop.example/x', EgressBlockedError], ['http://cdn2.shop.example/new.png', PictureRefused],
      ['https://127.0.0.1/x', PictureRefused], ['https://cdn2.shop.example:8443/x', PictureRefused], ['file:///etc/hosts', PictureRefused],
    ] as const) {
      answers['cdn.shop.example/moved'] = redirect(to);
      await expect(fetchPicture('https://cdn.shop.example/moved')).rejects.toBeInstanceOf(error);
    }
    expect(seen.every(r => r.url === '/moved')).toBe(true);
  });

  it('gives up after three redirects', async () => {
    for (let i = 0; i < 5; i++) answers[`cdn.shop.example/r${i}`] = redirect(`/r${i + 1}`);
    answers['cdn.shop.example/r5'] = (_req, res) => res.end('far away');
    await expect(fetchPicture('https://cdn.shop.example/r0')).rejects.toThrow('too many redirects');
    expect(seen).toHaveLength(4);
    expect((await fetchPicture('https://cdn.shop.example/r2')).toString()).toBe('far away');
  });

  it('takes nothing but a plain 200', async () => {
    for (const status of [204, 206, 403, 404, 500]) {
      answers['cdn.shop.example/odd'] = (_req, res) => { res.writeHead(status).end(); };
      await expect(fetchPicture('https://cdn.shop.example/odd')).rejects.toThrow(`answered ${status}`);
    }
  });

  it('counts the bytes as they come, not the length that is stated', async () => {
    let sent = 0;
    answers['cdn.shop.example/endless'] = (_req, res) => {
      const chunk = Buffer.alloc(256 * 1024);
      const more = () => {
        while (!res.destroyed && sent < 100 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) { res.once('drain', more); return; }
        }
        res.end();
      };
      more(); // no content-length: sent in chunks
    };
    await expect(fetchPicture('https://cdn.shop.example/endless')).rejects.toThrow(/over 5242880 bytes/);
    expect(sent).toBeLessThan(50 * 1024 * 1024);
  });

  it('refuses a packed answer, which could be far more than it counts for', async () => {
    let sent = 0;
    answers['cdn.shop.example/packed'] = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      const nothing = gzipSync(Buffer.alloc(0));
      const more = () => {
        while (!res.destroyed && sent < 1024 * 1024) {
          sent += nothing.length;
          if (!res.write(nothing)) { res.once('drain', more); return; }
        }
        res.end();
      };
      more();
    };
    await expect(fetchPicture('https://cdn.shop.example/packed')).rejects.toThrow('a packed answer');
    answers['cdn.shop.example/plain'] = (_req, res) => { res.writeHead(200, { 'content-encoding': 'identity' }).end('the lamp'); };
    expect((await fetchPicture('https://cdn.shop.example/plain')).toString()).toBe('the lamp');
  });

  it('counts the bytes of its redirects too', async () => {
    const half = Buffer.alloc(PICTURE_LIMITS.downloadMaxBytes / 2 + 1);
    answers['cdn.shop.example/moved'] = (_req, res) => { res.writeHead(302, { location: '/big' }).end(half); };
    answers['cdn.shop.example/big'] = (_req, res) => { res.end(half); };
    await expect(fetchPicture('https://cdn.shop.example/moved')).rejects.toThrow(/over \d+ bytes/);
    expect((await fetchPicture('https://cdn.shop.example/big')).length).toBe(half.length);
  });

  it('one time limit for all of it, redirects included', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const limits = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(150));
    answers['cdn.shop.example/moved'] = redirect('https://cdn2.shop.example/slow');
    answers['cdn2.shop.example/slow'] = (_req, res) => { res.write('a'); }; // and never ends
    const from = Date.now();
    await expect(fetchPicture('https://cdn.shop.example/moved')).rejects.toThrow();
    expect(Date.now() - from).toBeLessThan(5_000);
    expect(limits.mock.calls).toEqual([[PICTURE_LIMITS.downloadTimeoutMs]]);
  });

  it('stops when the app does', async () => {
    const stop = new AbortController();
    answers['cdn.shop.example/slow'] = (_req, res) => { res.write('a'); stop.abort(new Error('stopping')); };
    await expect(fetchPicture('https://cdn.shop.example/slow', stop.signal)).rejects.toThrow('stopping');
  });
});
