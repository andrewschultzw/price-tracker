import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import express from 'express';
import request from 'supertest';
import pino, { type Logger } from 'pino';
import { crashHandler, createCrashLogger, rememberRequest } from './crash-handlers.js';
import { scrubValue } from '../logger.js';

// Getter reads, counted by the budget tests.
let reads = 0;

function fakeLogger(flushes = true) {
  const fatal = vi.fn();
  const flush = vi.fn((cb?: (err?: Error) => void) => { if (flushes) cb?.(); });
  return { logger: { fatal, flush } as unknown as Logger, fatal, flush };
}

describe('crashHandler', () => {
  afterEach(() => vi.useRealTimers());

  it('logs a crash during a request at fatal, with its method and path (a buy token redacted), then exits 1', async () => {
    const { logger, fatal } = fakeLogger();
    const exit = vi.fn();
    const crash = crashHandler(logger, exit);
    const app = express();
    app.use(rememberRequest);
    app.post('/api/buy/:token/resolve', (_req, res) => {
      crash('unhandledRejection')(new Error('made-up fault'));
      res.end();
    });
    await request(app).post('/api/buy/Int3ntT0k3n/resolve');
    expect(fatal).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'unhandledRejection', method: 'POST', path: '/api/buy/[redacted]/resolve' }),
      'process crashed; exiting so systemd restarts it',
    );
    expect(JSON.stringify(fatal.mock.calls)).not.toContain('Int3nt');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('after the response has closed, names no route (a timer or queue job the request started is not that request)', async () => {
    const { logger, fatal } = fakeLogger();
    const exit = vi.fn();
    const crash = crashHandler(logger, exit);
    let later: Promise<void> = Promise.resolve();
    const app = express();
    app.use(rememberRequest);
    app.post('/api/trackers/:id/check', (_req, res) => {
      later = new Promise(done => setTimeout(() => {
        crash('uncaughtException')(new Error('made-up fault'));
        done();
      }, 50));
      res.end();
    });
    await request(app).post('/api/trackers/7/check');
    await later;
    expect(fatal).toHaveBeenCalledWith(
      expect.objectContaining({ method: null, path: null }), expect.any(String),
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a rejection with no Error still says what it was, and an escalated rejection gives its origin', () => {
    const { logger, fatal } = fakeLogger();
    const crash = crashHandler(logger, vi.fn());
    crash('unhandledRejection')(undefined);
    crash('uncaughtException')(new Error('top-level'), 'unhandledRejection');
    expect(fatal.mock.calls[0][0]).toMatchObject({ reason: 'undefined', kind: 'unhandledRejection' });
    expect(fatal.mock.calls[0][0]).not.toHaveProperty('origin');
    expect(fatal.mock.calls[1][0]).toMatchObject({ kind: 'uncaughtException', origin: 'unhandledRejection' });
  });

  it('a non-Error reason is shown as its value, with URLs reduced to scheme, host and path', () => {
    const { logger, fatal } = fakeLogger();
    const crash = crashHandler(logger, vi.fn());
    crash('unhandledRejection')({ code: 'E_MADE_UP' });
    crash('unhandledRejection')('fetch failed: https://shop.example/item?session=S3cr3tQ');
    expect(fatal.mock.calls[0][0].reason).toContain('E_MADE_UP');
    expect(fatal.mock.calls[1][0].reason).toContain('https://shop.example/item');
    expect(fatal.mock.calls[1][0].reason).not.toContain('S3cr3tQ');
  });

  it("a non-Error reason drops what a client sent (body, input), as the logger's error serializer does", () => {
    const { logger, fatal } = fakeLogger();
    crashHandler(logger, vi.fn())('unhandledRejection')({
      code: 'E_MADE_UP', body: 'card=4111made-up', nested: { input: 'https://shop.example/x?session=S3cr3tQ' },
    });
    const reason = fatal.mock.calls[0][0].reason as string;
    expect(reason).toContain('E_MADE_UP');
    expect(reason).not.toContain('4111made-up');
    expect(reason).not.toContain('S3cr3tQ');
    expect(reason).not.toContain('body');
  });

  it('a non-Error reason keeps an Error inside it, a Map, and a toJSON value, still scrubbed', () => {
    const { logger, fatal } = fakeLogger();
    const crash = crashHandler(logger, vi.fn());
    crash('unhandledRejection')({ code: 'E_MADE_UP', error: new Error('inner failure at https://shop.example/x?session=S3cr3tQ') });
    crash('unhandledRejection')(new Map([['stage', 'made-up-stage']]));
    crash('unhandledRejection')({ toJSON: () => ({ kind: 'made-up-kind', body: 'card=4111made-up' }) });
    const [nested, map, json] = fatal.mock.calls.map(c => c[0].reason as string);
    expect(nested).toContain('inner failure at https://shop.example/x');
    expect(nested).not.toContain('S3cr3tQ');
    expect(map).toContain('made-up-stage');
    expect(json).toContain('made-up-kind');
    expect(json).not.toContain('4111made-up');
  });

  it('a field whose getter throws is marked unreadable; the rest of the reason is kept', () => {
    const { logger, fatal } = fakeLogger();
    const reason = { code: 'E_MADE_UP' };
    Object.defineProperty(reason, 'broken', { enumerable: true, get: () => { throw new Error('getter blew up'); } });
    crashHandler(logger, vi.fn())('unhandledRejection')(reason);
    const text = fatal.mock.calls[0][0].reason as string;
    expect(text).toContain('E_MADE_UP');
    expect(text).toContain('[unreadable]');
  });

  it('a non-Error reason redacts named secrets (headers, cookies, tokens, passwords), at any depth and any spelling', () => {
    const { logger, fatal } = fakeLogger();
    crashHandler(logger, vi.fn())('unhandledRejection')({
      code: 'E_MADE_UP',
      config: { headers: { Authorization: 'Bearer SECRET1', 'X-API-Key': 'SECRET2', Cookie: 'sid=SECRET3' } },
      token: 'SECRET4', password: 'SECRET5', reset_token: 'SECRET6', clientSecret: 'SECRET7',
      seen: new Map([['set-cookie', 'SECRET8']]),
      tokenId: 42, passwordChanged: true,
    });
    const reason = fatal.mock.calls[0][0].reason as string;
    for (let i = 1; i <= 8; i++) expect(reason).not.toContain(`SECRET${i}`);
    expect(reason).toContain('E_MADE_UP');
    expect(reason).toContain("Authorization: '[redacted]'");
    // Ids and flags whose names only start that way are kept.
    expect(reason).toContain('tokenId: 42');
    expect(reason).toContain('passwordChanged: true');
  });

  it("an Error's own fields with secret names are redacted too", () => {
    const { logger, fatal } = fakeLogger();
    const err = Object.assign(new Error('made-up request failure'), { headers: { authorization: 'Bearer SECRET9' } });
    crashHandler(logger, vi.fn())('unhandledRejection')({ code: 'E_MADE_UP', err });
    const reason = fatal.mock.calls[0][0].reason as string;
    expect(reason).toContain('made-up request failure');
    expect(reason).not.toContain('SECRET9');
  });

  it('a top-level toJSON that throws: the reason is logged as its own fields, not lost, and without the function', () => {
    const { logger, fatal } = fakeLogger();
    crashHandler(logger, vi.fn())('unhandledRejection')({
      code: 'E_MADE_UP', toJSON() { throw new Error('toJSON blew up'); }, retry: () => 1,
    });
    const reason = fatal.mock.calls[0][0].reason as string;
    expect(reason).toContain('E_MADE_UP');
    expect(reason).not.toMatch(/toJSON|Function|retry/);
  });

  it('a toJSON getter that throws: the reason is logged as its own fields, not as unreadable', () => {
    const { logger, fatal } = fakeLogger();
    const reason = { code: 'E_MADE_UP' };
    Object.defineProperty(reason, 'toJSON', { enumerable: true, get: () => { throw new Error('getter blew up'); } });
    crashHandler(logger, vi.fn())('unhandledRejection')(reason);
    const text = fatal.mock.calls[0][0].reason as string;
    expect(text).toContain('E_MADE_UP');
    expect(text).not.toContain('[unreadable]');
  });

  it('more secret spellings are redacted (pass, pwd, passphrase, cookies, secretKey, vapidPrivateKey, rawHeaders pairs); flags are kept', () => {
    const { logger, fatal } = fakeLogger();
    crashHandler(logger, vi.fn())('unhandledRejection')({
      code: 'E_MADE_UP',
      auth: { user: 'pat@example.test', pass: 'SECRETA' },
      pwd: 'SECRETB', passphrase: 'SECRETC', cookies: { sid: 'SECRETD' }, secretKey: 'SECRETE', vapidPrivateKey: 'SECRETF',
      rawHeaders: ['Host', 'shop.example', 'Authorization', 'Bearer SECRETG', 'Cookie', 'sid=SECRETH'],
      hasToken: true, token: null,
    });
    const reason = fatal.mock.calls[0][0].reason as string;
    for (const s of 'ABCDEFGH') expect(reason).not.toContain(`SECRET${s}`);
    expect(reason).toContain("'shop.example'");
    expect(reason).toContain("'Authorization'");
    // Whether there is one, never what it is.
    expect(reason).toContain('hasToken: true');
    expect(reason).toContain('token: null');
  });

  it('a reason with very many fields reads at most a bounded number of them', () => {
    const { logger, fatal } = fakeLogger();
    let reads = 0;
    const wide = (n: number) => {
      const o: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) Object.defineProperty(o, `f${i}`, { enumerable: true, get: () => { reads++; return { a: 1, b: 2 }; } });
      return o;
    };
    // 50 x 50 getters, each returning an object: thousands of values unbounded.
    const reason: Record<string, unknown> = { code: 'E_MADE_UP' };
    for (let i = 0; i < 50; i++) reason[`g${i}`] = wide(50);
    crashHandler(logger, vi.fn())('unhandledRejection')(reason);
    expect(reads).toBeLessThanOrEqual(1000);
    const text = fatal.mock.calls[0][0].reason as string;
    expect(text).toContain('E_MADE_UP');
    expect(text).toContain('[too much to log]');
  });

  it.each([
    ['one wide object', () => {
      const o: Record<string, unknown> = {};
      for (let i = 0; i < 5000; i++) Object.defineProperty(o, `f${i}`, { enumerable: true, get: () => { reads++; return i; } });
      return o;
    }],
    ['one long array', () => Array.from({ length: 5000 }, (_, i) => ({ get v() { reads++; return i; } }))],
    ['one big Map', () => new Map(Array.from({ length: 5000 }, (_, i) => [`k${i}`, { get v() { reads++; return i; } }]))],
    ['one big Set', () => new Set(Array.from({ length: 5000 }, (_, i) => ({ get v() { reads++; return i; } })))],
  ])('%s: the fields past the limit are not read, and one marker stands for them', (_label, make) => {
    reads = 0;
    const out = scrubValue(make());
    expect(reads).toBeLessThanOrEqual(1000);
    const values = Array.isArray(out) ? out : Object.values(out as object);
    expect(values.length).toBeLessThanOrEqual(1001);
    expect(values.at(-1)).toBe('[too much to log]');
  });

  it('a long rawHeaders list is not read past the limit either', () => {
    reads = 0;
    const list = Array.from({ length: 5000 }, (_, i) => ({ get v() { reads++; return i; } }));
    const out = scrubValue({ rawHeaders: list }) as { rawHeaders: unknown[] };
    expect(reads).toBeLessThanOrEqual(1000);
    expect(out.rawHeaders.length).toBeLessThanOrEqual(1001);
    expect(out.rawHeaders.at(-1)).toBe('[too much to log]');
  });

  it('a big Map or Set is not iterated past the limit', () => {
    let steps = 0;
    class CountingMap<K, V> extends Map<K, V> {
      *[Symbol.iterator](): MapIterator<[K, V]> { for (const e of super[Symbol.iterator]()) { steps++; yield e; } return undefined; }
    }
    class CountingSet<T> extends Set<T> {
      *[Symbol.iterator](): SetIterator<T> { for (const e of super[Symbol.iterator]()) { steps++; yield e; } return undefined; }
    }
    scrubValue(new CountingMap(Array.from({ length: 100_000 }, (_, i) => [i, i])));
    expect(steps).toBeLessThanOrEqual(1001);
    steps = 0;
    scrubValue(new CountingSet(Array.from({ length: 100_000 }, (_, i) => i)));
    expect(steps).toBeLessThanOrEqual(1001);
  });

  it('password hashes and rawTrailers pairs are redacted', () => {
    const out = JSON.stringify(scrubValue({
      password_hash: 'SECRETA', passwordHash: 'SECRETB',
      rawTrailers: ['X-Made-Up', 'ok', 'Authorization', 'Bearer SECRETC'],
    }));
    for (const s of 'ABC') expect(out).not.toContain(`SECRET${s}`);
    expect(out).toContain('X-Made-Up');
  });

  it('a value nothing of which can be read is logged as unreadable, and the process still exits', () => {
    const { logger, fatal } = fakeLogger();
    const exit = vi.fn();
    // Every field read and key listing throws. (One whose prototype can't be
    // read breaks the handler's own instanceof check: that is the "the
    // error itself broke the logger" case below.)
    const hostile = new Proxy({}, {
      get() { throw new Error('no'); }, ownKeys() { throw new Error('no'); },
    });
    crashHandler(logger, exit)('unhandledRejection')(hostile);
    expect(fatal.mock.calls[0][0].reason).toBe("'[unreadable]'");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('binary data is logged as its size, not its bytes', () => {
    const { logger, fatal } = fakeLogger();
    const big = Buffer.alloc(10 * 1024 * 1024, 7);
    crashHandler(logger, vi.fn())('unhandledRejection')({
      code: 'E_MADE_UP', payload: big, view: new Uint8Array([1, 2, 3]), raw: new ArrayBuffer(16),
    });
    const reason = fatal.mock.calls[0][0].reason as string;
    expect(reason).toContain('[Buffer 10485760 bytes]');
    expect(reason).toContain('[Uint8Array 3 bytes]');
    expect(reason).toContain('[ArrayBuffer 16 bytes]');
    expect(reason.length).toBeLessThan(1000);
  });

  it('the crash logger has written its line by the time the call returns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crash-logger-'));
    const file = join(dir, 'out.log');
    const fd = openSync(file, 'w');
    try {
      const crashLogger = createCrashLogger(fd);
      // A file write can finish quickly even when async, so the read below
      // alone can't tell; the destination itself must be synchronous.
      const destination = (crashLogger as unknown as Record<symbol, { sync?: boolean }>)[pino.symbols.streamSym];
      expect(destination.sync).toBe(true);
      crashLogger.fatal({ kind: 'uncaughtException', url: 'https://shop.example/x?session=S3cr3tQ' }, 'made-up crash');
      const written = readFileSync(file, 'utf8');
      expect(JSON.parse(written)).toMatchObject({ level: 60, msg: 'made-up crash', url: 'https://shop.example/x' });
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('if the error breaks the logger, prints the original cause plainly and still exits 1', () => {
    const { logger, fatal } = fakeLogger();
    fatal.mockImplementation(() => { throw new Error('getter blew up'); });
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.fn();
    crashHandler(logger, exit)('uncaughtException')(new Error('the real fault at https://shop.example/item?session=S3cr3tQ'));
    expect(printed.mock.calls.flat().join(' ')).toContain('the real fault');
    expect(printed.mock.calls.flat().join(' ')).not.toContain('S3cr3tQ');
    expect(printed.mock.calls.flat().join(' ')).toContain('getter blew up');
    expect(exit).toHaveBeenCalledWith(1);
    printed.mockRestore();
  });

  it('outside a request: no method or path, and still exits 1', () => {
    const { logger, fatal } = fakeLogger();
    const exit = vi.fn();
    crashHandler(logger, exit)('uncaughtException')(new Error('made-up fault'));
    expect(fatal).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'uncaughtException', method: null, path: null }), expect.any(String),
    );
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('exits once, after the log is flushed, however many crashes follow', () => {
    const { logger, fatal, flush } = fakeLogger();
    const exit = vi.fn();
    const crash = crashHandler(logger, exit);
    crash('unhandledRejection')(new Error('first'));
    crash('uncaughtException')(new Error('second'));
    expect(fatal).toHaveBeenCalledTimes(2);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('exits anyway if the flush never finishes', () => {
    vi.useFakeTimers();
    const { logger } = fakeLogger(false);
    const exit = vi.fn();
    crashHandler(logger, exit)('unhandledRejection')(new Error('made-up fault'));
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('a real crash, in a child process', () => {
  const tsx = resolve(import.meta.dirname, '../../node_modules/.bin/tsx');
  const child = resolve(import.meta.dirname, 'crash-handlers.test-support.ts');
  const run = (mode: string) => spawnSync(tsx, [child, mode], {
    encoding: 'utf8', timeout: 20_000, env: { ...process.env, NODE_ENV: 'test' },
  });
  const fatalLine = (stdout: string) => stdout.split('\n')
    .filter(l => l.startsWith('{'))
    .map(l => JSON.parse(l) as Record<string, unknown>)
    .find(l => l.level === 60);

  it('a route rejecting after an await logs its route (token redacted) at fatal, and the process exits 1', () => {
    const r = run('in-request');
    expect(r.status).toBe(1);
    const line = fatalLine(r.stdout);
    expect(line).toMatchObject({
      kind: 'unhandledRejection', method: 'POST', path: '/api/buy/[redacted]/resolve',
      msg: 'process crashed; exiting so systemd restarts it',
    });
    expect(r.stdout).not.toContain('Int3nt');
  }, 30_000);

  it('the real server installs them first: a startup failure is logged at fatal, then exits 1', () => {
    // No settings key: index.ts fails at its first startup step, before the database.
    const index = resolve(import.meta.dirname, '../index.ts');
    const r = spawnSync(tsx, [index], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, NODE_ENV: 'test', SETTINGS_ENCRYPTION_KEY: '', DATABASE_PATH: '/nonexistent/never-opened.db' },
    });
    expect(r.status).toBe(1);
    const line = fatalLine(r.stdout);
    expect(line).toMatchObject({ kind: 'uncaughtException', method: null, path: null, msg: 'process crashed; exiting so systemd restarts it' });
    expect((line?.err as { message?: string }).message).toContain('SETTINGS_ENCRYPTION_KEY is required');
  }, 30_000);

  it('a throw outside any request logs at fatal with no route, and the process exits 1', () => {
    const r = run('no-request');
    expect(r.status).toBe(1);
    expect(fatalLine(r.stdout)).toMatchObject({ kind: 'uncaughtException', method: null, path: null });
  }, 30_000);
});
