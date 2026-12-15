import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { appErrorHandler, asyncRoute } from './http-errors.js';
import { logger } from '../logger.js';

function app(): express.Express {
  const a = express();
  a.use(express.json({ limit: '1kb' }));
  a.get('/sync', () => {
    throw new Error('SQLITE_ERROR: no such column: secret_col at /srv/app/db.js:10');
  });
  a.get('/async', asyncRoute(async () => {
    await Promise.resolve();
    throw new TypeError("Cannot read properties of undefined (reading 'x')");
  }));
  a.post('/json', (_req, res) => { res.json({ ok: true }); });
  a.use(appErrorHandler);
  return a;
}

describe('appErrorHandler', () => {
  it('answers a thrown error with a generic 500 and logs the detail', async () => {
    vi.mocked(logger.error).mockClear();
    const res = await request(app()).get('/sync');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong. Please try again.' });
    expect(res.text).not.toMatch(/SQLITE|secret_col|\/srv|at /);
    const [fields] = vi.mocked(logger.error).mock.calls[0] as [{ err: Error; path: string }];
    expect(fields.err.message).toContain('secret_col');
    expect(fields.path).toBe('/sync');
  });

  it('catches a rejected async handler (asyncRoute) the same way', async () => {
    const res = await request(app()).get('/async');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong. Please try again.' });
    expect(res.text).not.toMatch(/Cannot read|TypeError/);
  });

  it("keeps a library's 4xx status but not its message", async () => {
    const bad = await request(app()).post('/json').set('Content-Type', 'application/json').send('{"oops');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'The request could not be processed.' });
    expect(bad.text).not.toMatch(/JSON|position|Unexpected/);

    const big = await request(app()).post('/json').send({ x: 'y'.repeat(4000) });
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ error: 'That request is too large.' });
  });

  it('never sends HTML with a stack, whatever NODE_ENV says', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const res = await request(app()).get('/sync');
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.text).not.toMatch(/<pre>|\.js:\d+/);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
