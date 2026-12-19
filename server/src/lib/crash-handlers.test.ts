import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import express from 'express';
import request from 'supertest';
import type { Logger } from 'pino';
import { crashHandler, rememberRequest } from './crash-handlers.js';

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

  it('a throw outside any request logs at fatal with no route, and the process exits 1', () => {
    const r = run('no-request');
    expect(r.status).toBe(1);
    expect(fatalLine(r.stdout)).toMatchObject({ kind: 'uncaughtException', method: null, path: null });
  }, 30_000);
});
