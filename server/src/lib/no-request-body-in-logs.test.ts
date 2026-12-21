import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

// A request body never reaches the log, even when it can't be parsed: a
// malformed login or register body used to log the password (body-parser
// keeps the raw text on the error, and JSON.parse's message quotes it).
// The real logger configuration writes to memory here, so these are the
// lines production would write. Made-up values only.

const captured = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock('../logger.js', async importOriginal => {
  const real = await importOriginal<typeof import('../logger.js')>();
  const stream = { write: (line: string) => { captured.lines.push(line); } };
  return { ...real, logger: real.createLogger(stream) };
});

const { _setDbForTesting } = await import('../db/connection.js');
const { initializeSchema } = await import('../db/schema.js');
const { default: authRoutes } = await import('../routes/auth.js');
const { appErrorHandler } = await import('./http-errors.js');
const { errSerializer } = await import('../logger.js');

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  app.use(appErrorHandler);
  return app;
}

const SECRET = 'Hunter2-made-up-secret';
// Malformed in different places, so JSON.parse's quoted snippet lands on the password.
const BAD_BODIES = [
  `{"email":"pat@example.test","password":"${SECRET}"`,                  // unterminated
  `{"email":"pat@example.test","password":"${SECRET}",}`,                // trailing comma
  `{"email":"pat@example.test","password":${SECRET}}`,                   // unquoted value
  `{"email":"pat@example.test" "password":"${SECRET}"}`,                 // missing comma
];

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  captured.lines.length = 0;
});

afterEach(() => {
  _setDbForTesting(null);
});

describe('malformed JSON bodies are not logged', () => {
  for (const path of ['/api/auth/login', '/api/auth/register']) {
    for (const body of BAD_BODIES) {
      it(`${path}: ${body.slice(-30)}`, async () => {
        const res = await request(makeApp())
          .post(path)
          .set('Content-Type', 'application/json')
          .send(body);
        expect(res.status).toBe(400);
        expect(JSON.stringify(res.body)).not.toContain(SECRET.slice(0, 6));

        const log = captured.lines.join('');
        // The rejection is logged, with enough to know what happened...
        const line = captured.lines.map(l => JSON.parse(l)).find(l => l.msg === 'Request rejected');
        expect(line).toMatchObject({ status: 400, method: 'POST', err: { bodyParserType: 'entity.parse.failed' } });
        // ...and nothing of the body: not the password, nor any piece of it, nor the email.
        expect(log).not.toContain(SECRET.slice(0, 6));
        expect(log).not.toContain(SECRET.slice(-6));
        expect(log).not.toContain('pat@example');
        expect(line.err.body).toBeUndefined();
      });
    }
  }
});

describe('errSerializer', () => {
  it('drops `body` from any error and keeps the rest', () => {
    const err = Object.assign(new Error('upstream said no'), { body: 'secret stuff', statusCode: 502 });
    const out = errSerializer(err) as Record<string, unknown>;
    expect(out.body).toBeUndefined();
    expect(out).toMatchObject({ message: 'upstream said no', statusCode: 502 });
    expect(String(out.stack)).toContain('upstream said no');
  });

  it('passes a non-object through', () => {
    expect(errSerializer('plain')).toBe('plain');
  });

  it("never changes the caller's object (a thrown non-Error)", () => {
    const thrown = { status: 400, body: 'secret stuff' };
    const out = errSerializer(thrown) as Record<string, unknown>;
    expect(out.body).toBeUndefined();
    expect(out.status).toBe(400);
    expect(thrown).toEqual({ status: 400, body: 'secret stuff' });
  });

  it('drops a body nested in a cause or an aggregate', () => {
    const inner = Object.assign(new Error('inner'), { body: 'secret stuff' });
    const wrapped = new Error('outer', { cause: inner });
    const agg = new AggregateError([Object.assign(new Error('one'), { body: 'secret stuff' })], 'many');
    expect(JSON.stringify(errSerializer(wrapped))).not.toContain('secret stuff');
    expect(JSON.stringify(errSerializer(agg))).not.toContain('secret stuff');
  });

  it('drops a body inside a plain-object field, however deep', () => {
    const shallow = Object.assign(new Error('x'), { cause: { body: 'secret stuff' } });
    const deep = Object.assign(new Error('x'), {
      detail: { a: { b: { c: { d: { e: { f: { body: 'secret stuff' } } } } } } },
    });
    expect(JSON.stringify(errSerializer(shallow))).not.toContain('secret stuff');
    expect(JSON.stringify(errSerializer(deep))).not.toContain('secret stuff');
  });

  it('keeps fields that are not plain objects as they would log (Date, URL); binary data as its size', () => {
    const err = Object.assign(new Error('x'), {
      until: new Date(0),
      url: new URL('https://x.test/a'),
      bytes: Buffer.from('hi'),
      nested: { view: new Uint8Array(4096) },
    });
    const out = JSON.parse(JSON.stringify(errSerializer(err)));
    expect(out.until).toBe('1970-01-01T00:00:00.000Z');
    expect(out.url).toBe('https://x.test/a');
    expect(out.bytes).toBe('[Buffer 2 bytes]');
    expect(out.nested.view).toBe('[Uint8Array 4096 bytes]');
  });

  it("redacts more secret spellings in an error (nodemailer's auth.pass, rawHeaders pairs), keeps flags", () => {
    const err = Object.assign(new Error('made-up send failure'), {
      auth: { user: 'pat@example.test', pass: 'SECRETA' },
      passphrase: 'SECRETB', secretKey: 'SECRETC', vapidPrivateKey: 'SECRETD', cookies: 'SECRETE',
      rawHeaders: ['Host', 'shop.example', 'authorization', 'Bearer SECRETF'],
      hasToken: false,
    });
    const out = errSerializer(err) as Record<string, unknown>;
    const text = JSON.stringify(out);
    for (const s of 'ABCDEF') expect(text).not.toContain(`SECRET${s}`);
    expect(out.rawHeaders).toEqual(['Host', 'shop.example', 'authorization', '[redacted]']);
    expect(out.hasToken).toBe(false);
  });

  it('hides a parse failure wrapped in another error, message included', () => {
    let parseErr: unknown;
    try { JSON.parse(`{"password":${SECRET}}`); } catch (e) { parseErr = e; }
    Object.assign(parseErr as object, { type: 'entity.parse.failed', body: `{"password":${SECRET}}` });
    const wrapped = new Error('wrapped', { cause: parseErr });
    const out = JSON.stringify(errSerializer(wrapped));
    expect(out).not.toContain(SECRET.slice(0, 6));
    expect(out).toContain('Request body is not valid JSON');
  });

  it("drops ERR_INVALID_URL's input (a URL that may carry a secret)", () => {
    let urlErr: unknown;
    try { new URL('not a url/secret-topic-123'); } catch (e) { urlErr = e; }
    const out = errSerializer(urlErr) as Record<string, unknown>;
    expect(out.input).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('secret-topic-123');
    expect(out.code).toBe('ERR_INVALID_URL');
  });

  it("keeps body-parser's error type for other failures (a body too large)", () => {
    const tooLarge = Object.assign(new Error('request entity too large'), { type: 'entity.too.large', status: 413 });
    expect(errSerializer(tooLarge)).toMatchObject({ bodyParserType: 'entity.too.large', status: 413 });
  });
});
