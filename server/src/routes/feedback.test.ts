import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import sharp from 'sharp';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { apiKeyMiddleware } from '../auth/apiKey.js';
import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { _setUploadsDirForTests } from '../feedback/storage.js';
import { createFeedbackRouter, mountFeedback, type FeedbackRateLimits } from './feedback.js';

// Made-up users and text only: this repo is public.

function seedUser(email: string, role: 'user' | 'admin' = 'user'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'A', ?, 1)`,
  ).run(email, role).lastInsertRowid);
}

function cookie(userId: number, role: 'user' | 'admin' = 'user'): string {
  return `access_token=${sessionToken({ userId, email: 'someone@example.test', role })}`;
}

/** The same order as app.ts: feedback before the app-wide 100kb parser, then the API-key routes. */
function makeApp(limits?: FeedbackRateLimits): express.Express {
  const app = express();
  mountFeedback(app, limits ? createFeedbackRouter(limits) : undefined);
  app.use(express.json());
  app.use(cookieParser());
  app.put('/api/other', apiKeyMiddleware, authMiddleware, (_req, res) => { res.json({ ok: true }); });
  return app;
}

async function png(w = 64, h = 48): Promise<Buffer> {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 40, b: 90 } } }).png().toBuffer();
}

/** A JPEG carrying a camera make and GPS position, as a phone photo would. */
async function jpegWithGps(): Promise<Buffer> {
  return sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 10, g: 120, b: 30 } } })
    .jpeg()
    .withExif({
      IFD0: { Make: 'MadeUpCam', Model: 'Test 1' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '41/1 52/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '87/1 37/1 0/1' },
    })
    .toBuffer();
}

const b64 = (b: Buffer) => b.toString('base64');

let uploads: string;
let app: express.Express;
let alice: number;
let bob: number;
let admin: number;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  uploads = mkdtempSync(join(tmpdir(), 'feedback-test-'));
  _setUploadsDirForTests(uploads);
  app = makeApp();
  alice = seedUser('alice@example.test');
  bob = seedUser('bob@example.test');
  admin = seedUser('admin@example.test', 'admin');
});

afterEach(() => {
  rmSync(uploads, { recursive: true, force: true });
});

function submit(userId: number, body: object) {
  return request(app).post('/api/feedback').set('Cookie', cookie(userId)).send(body);
}

describe('POST /api/feedback', () => {
  it('needs a signed-in user', async () => {
    const res = await request(app).post('/api/feedback').send({ message: 'hi' });
    expect(res.status).toBe(401);
  });

  it('stores a submission with links, page and a screenshot, and lists it back', async () => {
    const res = await submit(alice, {
      message: 'The chart  is\tcut off\non small screens.',
      links: ['https://example.test/a?b=1', '  '],
      page_path: '/trackers/12?tab=history#x',
      screenshots: [b64(await png())],
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: expect.any(Number), status: 'submitted' });

    const list = await request(app).get('/api/feedback').set('Cookie', cookie(alice));
    expect(list.status).toBe(200);
    const [item] = list.body.feedback;
    expect(item.message).toBe('The chart  is\tcut off\non small screens.');
    expect(item.links).toEqual(['https://example.test/a?b=1']);
    expect(item.page_path).toBe('/trackers/12');
    expect(item.status).toBe('submitted');
    expect(item.attachments).toHaveLength(1);
    expect(item).not.toHaveProperty('user_id');
    expect(readdirSync(uploads)).toEqual([`${item.attachments[0].file_id}.webp`]);

    const ev = getDb().prepare('SELECT actor, from_status, to_status FROM feedback_events WHERE feedback_id = ?').all(res.body.id);
    expect(ev).toEqual([{ actor: 'user', from_status: null, to_status: 'submitted' }]);
  });

  it('strips control and bidi characters from the message, keeping newlines', async () => {
    const res = await submit(alice, { message: 'a\u0000b\u202ec\u2066d\ne\u0007' });
    expect(res.status).toBe(201);
    const row = getDb().prepare('SELECT message FROM feedback WHERE id = ?').get(res.body.id) as { message: string };
    expect(row.message).toBe('abcd\ne');
  });

  it('strips the LRM, RLM and ALM direction marks too', async () => {
    const c = String.fromCharCode;
    const res = await submit(alice, { message: `x${c(0x200e)}y${c(0x200f)}z${c(0x061c)}!` });
    const row = getDb().prepare('SELECT message FROM feedback WHERE id = ?').get(res.body.id) as { message: string };
    expect(row.message).toBe('xyz!');
  });

  it('stores script-looking text as plain text', async () => {
    const text = '<script>alert(1)</script> javascript:alert(1)';
    const res = await submit(alice, { message: text });
    expect(res.status).toBe(201);
    const list = await request(app).get('/api/feedback').set('Cookie', cookie(alice));
    expect(list.body.feedback[0].message).toBe(text);
  });

  it.each([
    ['an empty message', { message: '  \n ' }],
    ['a message over 4000 characters', { message: 'x'.repeat(4001) }],
    ['six links', { message: 'hi', links: Array.from({ length: 6 }, (_, i) => `https://example.test/${i}`) }],
    ['a javascript: link', { message: 'hi', links: ['javascript:alert(1)'] }],
    ['a link with a password', { message: 'hi', links: ['https://u:p@example.test/'] }],
    ['a data: link', { message: 'hi', links: ['data:text/html,<b>x</b>'] }],
    ['an absolute page URL', { message: 'hi', page_path: 'https://evil.test/' }],
    ['a protocol-relative page path', { message: 'hi', page_path: '//evil.test/x' }],
    ['an unknown field', { message: 'hi', user_id: 3 }],
    ['four screenshots', { message: 'hi', screenshots: ['aGk=', 'aGk=', 'aGk=', 'aGk='] }],
    ['a screenshot that is not base64', { message: 'hi', screenshots: ['not base64!'] }],
  ])('refuses %s with a 400 and stores nothing', async (_name, body) => {
    const res = await submit(alice, body);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 0 });
  });

  // Entries that would fail the schema show the length is checked before it.
  it.each([
    ['links', 5, 'At most 5 links, please.'],
    ['screenshots', 3, 'At most 3 screenshots, please.'],
  ])('checks how many %s there are before looking at them', async (field, max, message) => {
    const over = await submit(alice, { message: 'hi', [field]: Array(max + 1).fill(0) });
    expect(over.status).toBe(400);
    expect(over.body.error).toBe(message);

    const atLimit = await submit(alice, { message: 'hi', [field]: Array(max).fill(0) });
    expect(atLimit.status).toBe(400);
    expect(atLimit.body.error).toBe('That feedback could not be read. Please try again.');
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 0 });
  });

  it('accepts five links and three screenshots', async () => {
    const shot = b64(await png());
    const links = Array.from({ length: 5 }, (_, i) => `https://example.test/${i}`);
    const res = await submit(alice, { message: 'hi', links, screenshots: [shot, shot, shot] });
    expect(res.status).toBe(201);
  });

  it('accepts exactly 4000 characters, counted as characters not UTF-16 units', async () => {
    const res = await submit(alice, { message: '\u{1F600}'.repeat(4000) });
    expect(res.status).toBe(201);
  });

  it('checks screenshots by content, not by name: text dressed as an image is refused', async () => {
    const res = await submit(alice, { message: 'hi', screenshots: [b64(Buffer.from('GIF89a but really just text, not an image'))] });
    expect(res.status).toBe(400);
    expect(readdirSync(uploads)).toEqual([]);
  });

  it('refuses image formats outside PNG, JPEG and WebP (a real GIF)', async () => {
    const gif = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).gif().toBuffer();
    const res = await submit(alice, { message: 'hi', screenshots: [b64(gif)] });
    expect(res.status).toBe(400);
  });

  it('refuses an image over 40 megapixels from its header, before decoding it', async () => {
    // 7000x7000 of one colour: small on the wire, 49M pixels once decoded.
    const bomb = await sharp({ create: { width: 7000, height: 7000, channels: 3, background: '#000' } })
      .png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const res = await submit(alice, { message: 'hi', screenshots: [b64(bomb)] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('That screenshot is too large. Try a smaller one.');
    expect(res.status).toBe(400);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 0 });
  });

  it('re-encodes to WebP and drops EXIF and GPS data', async () => {
    const input = await jpegWithGps();
    expect((await sharp(input).metadata()).exif).toBeDefined(); // the fixture really carries it

    const res = await submit(alice, { message: 'photo', screenshots: [b64(input)] });
    expect(res.status).toBe(201);
    const [name] = readdirSync(uploads);
    const stored = readFileSync(join(uploads, name));
    const meta = await sharp(stored).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(stored.includes(Buffer.from('MadeUpCam'))).toBe(false);
  });

  it('shrinks large screenshots to at most 2560 on the long edge', async () => {
    const res = await submit(alice, { message: 'big', screenshots: [b64(await png(3000, 1000))] });
    expect(res.status).toBe(201);
    const row = getDb().prepare('SELECT width, height FROM feedback_attachments').get();
    expect(row).toEqual({ width: 2560, height: 853 });
  });

  it('limits each user to 5 submissions an hour, separately per user', async () => {
    for (let i = 0; i < 5; i++) expect((await submit(alice, { message: `n${i}` })).status).toBe(201);
    const sixth = await submit(alice, { message: 'n5' });
    expect(sixth.status).toBe(429);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 5 });
    expect((await submit(bob, { message: 'mine' })).status).toBe(201);
  });

  it('refuses screenshots once the user has 50 MB stored, but still takes text', async () => {
    const id = Number(getDb().prepare(
      `INSERT INTO feedback (user_id, message, created_at, updated_at) VALUES (?, 'old', 'x', 'x')`,
    ).run(alice).lastInsertRowid);
    getDb().prepare(
      `INSERT INTO feedback_attachments (feedback_id, file_id, mime, bytes, width, height, created_at)
       VALUES (?, ?, 'image/webp', ?, 1, 1, 'x')`,
    ).run(id, 'a'.repeat(32), 50 * 1024 * 1024);

    const withShot = await submit(alice, { message: 'more', screenshots: [b64(await png())] });
    expect(withShot.status).toBe(413);
    expect(readdirSync(uploads)).toEqual([]);
    expect((await submit(alice, { message: 'text only' })).status).toBe(201);
    expect((await submit(bob, { message: 'b', screenshots: [b64(await png())] })).status).toBe(201);
  });
});

describe('body size', () => {
  let server: http.Server;
  let port: number;
  beforeEach(async () => {
    server = http.createServer(app);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>(r => server.close(() => r()));
  });

  function raw(headers: Record<string, string>, body?: Buffer): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/feedback', headers: { ...headers, Cookie: cookie(alice) } }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  it('refuses a declared body over 12 MB with 413 before reading it', async () => {
    expect(await raw({ 'Content-Type': 'application/json', 'Content-Length': String(12 * 1024 * 1024 + 1) })).toBe(413);
  });

  it('refuses a chunked body (no length) with 411', async () => {
    expect(await raw({ 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' }, Buffer.from('{"message":"hi"}'))).toBe(411);
  });

  it('accepts a body over the app-wide 100kb limit on the submit route', async () => {
    const res = await submit(alice, { message: 'hi', screenshots: [b64(randomBytes(300 * 1024))] });
    // Big enough to pass the body parsers; refused later only because it isn't an image.
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/PNG, JPEG or WebP/);
  });

  it('leaves every other route on the app-wide limit: a 12 MB body elsewhere is refused', async () => {
    const big = { pad: 'x'.repeat(12 * 1024 * 1024 - 100) };
    const other = await request(app).put('/api/other').send(big);
    expect(other.status).toBe(413);
    // Including unknown paths under /api/feedback, which fall through to it.
    const under = await request(app).post('/api/feedback/elsewhere').set('Cookie', cookie(alice)).send({ pad: 'x'.repeat(200 * 1024) });
    expect(under.status).toBe(413);
  });
});

describe('GET /api/feedback/attachments/:fileId', () => {
  async function aliceScreenshot(): Promise<string> {
    const res = await submit(alice, { message: 'shot', screenshots: [b64(await png())] });
    expect(res.status).toBe(201);
    return (getDb().prepare('SELECT file_id FROM feedback_attachments').get() as { file_id: string }).file_id;
  }

  it('serves the owner their screenshot with locked-down headers', async () => {
    const fileId = await aliceScreenshot();
    const res = await request(app).get(`/api/feedback/attachments/${fileId}`).set('Cookie', cookie(alice)).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/webp');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'");
    expect((await sharp(res.body as Buffer).metadata()).format).toBe('webp');
  });

  it("gives another user a 404 for someone else's screenshot", async () => {
    const fileId = await aliceScreenshot();
    const res = await request(app).get(`/api/feedback/attachments/${fileId}`).set('Cookie', cookie(bob));
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it('serves the admin any screenshot', async () => {
    const fileId = await aliceScreenshot();
    const res = await request(app).get(`/api/feedback/attachments/${fileId}`).set('Cookie', cookie(admin, 'admin'));
    expect(res.status).toBe(200);
  });

  it('needs a signed-in user', async () => {
    const fileId = await aliceScreenshot();
    expect((await request(app).get(`/api/feedback/attachments/${fileId}`)).status).toBe(401);
  });

  it.each(['../../etc/passwd', '..%2f..%2fetc%2fpasswd', 'A'.repeat(32), 'nope'])('404s a malformed id (%s)', async id => {
    const res = await request(app).get(`/api/feedback/attachments/${id}`).set('Cookie', cookie(admin, 'admin'));
    expect(res.status).toBe(404);
  });

  it('only lists your own feedback', async () => {
    await aliceScreenshot();
    const res = await request(app).get('/api/feedback').set('Cookie', cookie(bob));
    expect(res.body.feedback).toEqual([]);
  });

  it('is not reachable with an API key, even the shared key that acts as the admin', async () => {
    const fileId = await aliceScreenshot();
    const prevKey = process.env.PRICE_TRACKER_API_KEY;
    const prevUser = process.env.PRICE_TRACKER_API_KEY_USER_ID;
    process.env.PRICE_TRACKER_API_KEY = 'made-up-shared-key-for-tests';
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(admin);
    try {
      // The key works elsewhere...
      expect((await request(app).put('/api/other').set('X-API-Key', 'made-up-shared-key-for-tests').send({})).status).toBe(200);
      // ...but not here.
      const shot = await request(app).get(`/api/feedback/attachments/${fileId}`).set('X-API-Key', 'made-up-shared-key-for-tests');
      expect(shot.status).toBe(401);
      const list = await request(app).get('/api/feedback').set('X-API-Key', 'made-up-shared-key-for-tests');
      expect(list.status).toBe(401);
    } finally {
      if (prevKey === undefined) delete process.env.PRICE_TRACKER_API_KEY; else process.env.PRICE_TRACKER_API_KEY = prevKey;
      if (prevUser === undefined) delete process.env.PRICE_TRACKER_API_KEY_USER_ID; else process.env.PRICE_TRACKER_API_KEY_USER_ID = prevUser;
    }
  });
});

describe('app.ts mount order', () => {
  it('mounts feedback before the app-wide 100kb JSON parser', () => {
    // Check app.ts's text: if mountFeedback moved below
    // app.use(express.json()), screenshots over 100kb would break.
    const src = readFileSync(join(import.meta.dirname, '..', 'app.ts'), 'utf8');
    const mount = src.indexOf('mountFeedback(app)');
    const parser = src.indexOf('app.use(express.json())');
    expect(mount).toBeGreaterThan(-1);
    expect(parser).toBeGreaterThan(-1);
    expect(mount).toBeLessThan(parser);
  });
});

describe('rate limits', () => {
  it('limits accepted submissions per day', async () => {
    app = makeApp({ perHour: 100, perDay: 3, attemptsPerHour: 100 });
    for (let i = 0; i < 3; i++) expect((await submit(alice, { message: `d${i}` })).status).toBe(201);
    expect((await submit(alice, { message: 'd3' })).status).toBe(429);
    expect((await submit(bob, { message: 'other user' })).status).toBe(201);
  });

  it("doesn't count refused submissions against the hourly limit", async () => {
    for (let i = 0; i < 6; i++) expect((await submit(alice, { message: ' ' })).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await submit(alice, { message: `ok${i}` })).status).toBe(201);
    expect((await submit(alice, { message: 'one too many' })).status).toBe(429);
  });

  it("can't be dodged by dropping the connection after sending", async () => {
    const limited = makeApp({ perHour: 2, perDay: 100, attemptsPerHour: 100 });
    const server = http.createServer(limited);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const body = Buffer.from(JSON.stringify({ message: 'sent then dropped' }));
      for (let i = 0; i < 4; i++) {
        await new Promise<void>(resolve => {
          const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: '/api/feedback', agent: false,
            headers: { Cookie: cookie(alice), 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
          });
          req.on('error', () => resolve());
          req.on('close', () => resolve());
          req.end(body, () => setTimeout(() => req.destroy(), 5));
        });
      }
      // Let any in-flight handlers finish.
      await new Promise(r => setTimeout(r, 200));
      expect((getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get() as { n: number }).n).toBe(2);
      const next = await request(limited).post('/api/feedback').set('Cookie', cookie(alice)).send({ message: 'and now?' });
      expect(next.status).toBe(429);
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it('caps all attempts, refused ones included', async () => {
    app = makeApp({ perHour: 100, perDay: 100, attemptsPerHour: 4 });
    for (let i = 0; i < 4; i++) expect((await submit(alice, { message: ' ' })).status).toBe(400);
    expect((await submit(alice, { message: 'fine now?' })).status).toBe(429);
  });
});

describe('failures', () => {
  it('removes saved screenshots and stores nothing when the insert fails', async () => {
    getDb().exec('DROP TABLE feedback_events'); // the last insert in the transaction now fails
    const res = await submit(alice, { message: 'with a shot', screenshots: [b64(await png())] });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong. Please try again.' });
    expect(readdirSync(uploads)).toEqual([]);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback_attachments').get()).toEqual({ n: 0 });
  });

  it('refuses an unsupported body encoding as the client\'s problem (415), with a generic message', async () => {
    const res = await request(app).post('/api/feedback').set('Cookie', cookie(alice))
      .set('Content-Type', 'application/json').set('Content-Encoding', 'made-up-enc').send('{"message":"hi"}');
    expect(res.status).toBe(415);
    expect(res.body).toEqual({ error: 'That feedback could not be read. Please try again.' });
  });

  it('refuses malformed JSON with a generic 400', async () => {
    const res = await request(app).post('/api/feedback').set('Cookie', cookie(alice))
      .set('Content-Type', 'application/json').send('{"message":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'That feedback could not be read. Please try again.' });
  });
});
