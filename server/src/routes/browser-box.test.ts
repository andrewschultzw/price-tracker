import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

vi.mock('../notifications/ntfy.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../notifications/ntfy.js')>()),
  sendNtfyDigest: vi.fn(async () => true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, getTrackerUrlById } from '../db/queries.js';
import { _resetBrowserBoxWarningsForTests } from '../scheduler/browser-box.js';
import browserBoxRoutes from './browser-box.js';
import { logger } from '../logger.js';
import { appErrorHandler } from '../lib/http-errors.js';

// Made-up page with the structure of a Home Depot product page (price 42.97).
const HD_HTML = readFileSync(join(__dirname, '../scraper/strategies/__fixtures__/homedepot-pip-madeup.html'), 'utf-8');
const HD_URL = 'https://www.homedepot.com/p/Example-10-pc-Hex-Bit-Set-00-00-0000/100000001';
const TOKEN = 'made-up-box-token';
const ENV_KEYS = ['BROWSER_BOX_ENABLED', 'BROWSER_BOX_TOKEN_SHA256', 'BROWSER_BOX_HOSTS', 'BROWSER_BOX_ALLOWED_IP'];

function makeApp(): express.Express {
  const app = express();
  app.use('/api/browser-box', browserBoxRoutes);
  app.use(express.json()); // the app-wide parser comes after, as in index.ts
  return app;
}

function enable(): void {
  process.env.BROWSER_BOX_ENABLED = 'true';
  process.env.BROWSER_BOX_TOKEN_SHA256 = createHash('sha256').update(TOKEN).digest('hex');
  process.env.BROWSER_BOX_HOSTS = 'homedepot.com';
}

/** An admin's Home Depot seller with a job due now. */
function seedDueJob(): number {
  const userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('a@example.com', 'h', 'A', 'admin', 1)`,
  ).run().lastInsertRowid);
  const tracker = createTracker({ name: 'Bit set', url: HD_URL, user_id: userId });
  const sellerId = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number }).id;
  getDb().prepare(`UPDATE tracker_urls SET fetch_via = 'browser_box', status = 'active' WHERE id = ?`).run(sellerId);
  getDb().prepare(
    `INSERT INTO browser_jobs (tracker_url_id, host, state, not_before_ms, created_at_ms, updated_at_ms)
     VALUES (?, 'homedepot.com', 'queued', 0, 0, 0)`,
  ).run(sellerId);
  return sellerId;
}

beforeEach(() => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  for (const k of ENV_KEYS) delete process.env[k];
  _resetBrowserBoxWarningsForTests();
  // Daytime in the box's zone, whatever the clock says when tests run.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 14, 16, 0)));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const k of ENV_KEYS) delete process.env[k];
  _setDbForTesting(null);
  resetCrypto();
});

describe('patient browser API auth', () => {
  it('is not there at all while the feature is off', async () => {
    const res = await request(makeApp()).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(404);
  });

  it('rejects a missing or wrong token', async () => {
    enable();
    expect((await request(makeApp()).post('/api/browser-box/jobs/claim')).status).toBe(401);
    expect((await request(makeApp()).post('/api/browser-box/jobs/claim').set('Authorization', 'Bearer nope')).status).toBe(401);
  });

  it('is not there for requests that came through the reverse proxy', async () => {
    enable();
    const res = await request(makeApp())
      .post('/api/browser-box/jobs/claim')
      .set('Authorization', `Bearer ${TOKEN}`)
      .set('X-Forwarded-For', '203.0.113.9');
    expect(res.status).toBe(404);
  });

  it('checks the token before reading the body', async () => {
    // A body the parser would reject (400) gets 401 without a token: the
    // token is checked first, so a stranger's large body is never parsed.
    // (A real multi-megabyte upload here races the early 401: ECONNRESET.)
    enable();
    const app = makeApp();
    const stranger = await request(app)
      .post('/api/browser-box/jobs/1/result')
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(stranger.status).toBe(401);
    const box = await request(app)
      .post('/api/browser-box/jobs/1/result')
      .set('Authorization', `Bearer ${TOKEN}`)
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(box.status).toBe(400);
    // The parser's rejection (Express's default handler, not JSON), not the
    // route's own JSON 400 for a missing html field.
    expect(box.headers['content-type'] ?? '').not.toMatch(/json/);
  });

  it('rejects other addresses when one is pinned', async () => {
    enable();
    process.env.BROWSER_BOX_ALLOWED_IP = '192.0.2.10';
    const res = await request(makeApp()).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(401);
  });
});

describe('patient browser API jobs', () => {
  it('claim → result: the price is recorded from the posted page', async () => {
    enable();
    const sellerId = seedDueJob();
    const app = makeApp();

    const claim = await request(app).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`);
    expect(claim.status).toBe(200);
    expect(claim.body).toMatchObject({ url: HD_URL, host: 'homedepot.com' });

    // Nothing else may go out while that page is out.
    expect((await request(app).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`)).status).toBe(204);

    const hb = await request(app).post(`/api/browser-box/jobs/${claim.body.job_id}/heartbeat`).set('Authorization', `Bearer ${TOKEN}`);
    expect(hb.status).toBe(200);

    // A real product page is well over the app-wide 100kb limit; send it gzipped.
    const big = HD_HTML + `<!-- ${'x'.repeat(300_000)} -->`;
    const body = gzipSync(JSON.stringify({ html: big, final_url: HD_URL, http_status: 200 }));
    const result = await request(app)
      .post(`/api/browser-box/jobs/${claim.body.job_id}/result`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      // superagent would re-serialize the Buffer as JSON; send the bytes as-is.
      .serialize((b: unknown) => b as string)
      .send(body);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ verdict: 'ok', keep_tab: false });
    expect(getTrackerUrlById(sellerId)!.last_price).toBe(42.97);

    // The job is finished: further posts are refused.
    const again = await request(app)
      .post(`/api/browser-box/jobs/${claim.body.job_id}/result`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ html: HD_HTML, final_url: HD_URL });
    expect(again.status).toBe(409);
  });

  it('validates the result body', async () => {
    enable();
    seedDueJob();
    const app = makeApp();
    const claim = await request(app).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`);
    const post = (body: object) => request(app)
      .post(`/api/browser-box/jobs/${claim.body.job_id}/result`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send(body);
    expect((await post({ final_url: HD_URL })).status).toBe(400);
    expect((await post({ html: HD_HTML, final_url: 'javascript:alert(1)' })).status).toBe(400);
    expect((await post({ html: HD_HTML, final_url: HD_URL, http_status: 'ok' })).status).toBe(400);
    expect((await request(app).post('/api/browser-box/jobs/abc/heartbeat').set('Authorization', `Bearer ${TOKEN}`)).status).toBe(400);
  });

  it("a result whose recording rejects (a database fault) is a 500 from the route's own catch", async () => {
    enable();
    seedDueJob();
    const app = makeApp();
    const claim = await request(app).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`);
    vi.spyOn(logger, 'error').mockImplementation((() => {}) as never);
    getDb().exec('DROP TABLE browser_jobs');
    const res = await request(app)
      .post(`/api/browser-box/jobs/${claim.body.job_id}/result`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ html: HD_HTML, final_url: HD_URL, http_status: 200 });
    expect(res.status).toBe(500);
  });

  it("a failure in the route's own error handling still answers (asyncRoute), not a crash", async () => {
    enable();
    seedDueJob();
    const app = makeApp();
    app.use(appErrorHandler);
    const claim = await request(app).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`);
    getDb().exec('DROP TABLE browser_jobs');
    // The route's catch logs first; that log call failing escapes the catch.
    vi.spyOn(logger, 'error')
      .mockImplementationOnce(() => { throw new Error('made-up log failure'); })
      .mockImplementation((() => {}) as never);
    const res = await request(app)
      .post(`/api/browser-box/jobs/${claim.body.job_id}/result`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ html: HD_HTML, final_url: HD_URL, http_status: 200 });
    expect(res.status).toBe(500);
  });

  it('abandon gives the job back; status reports the queue', async () => {
    enable();
    seedDueJob();
    const app = makeApp();
    const claim = await request(app).post('/api/browser-box/jobs/claim').set('Authorization', `Bearer ${TOKEN}`);
    const ab = await request(app)
      .post(`/api/browser-box/jobs/${claim.body.job_id}/abandon`)
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ reason: 'tab crashed' });
    expect(ab.status).toBe(200);
    const status = await request(app).get('/api/browser-box/status').set('Authorization', `Bearer ${TOKEN}`);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ enabled: true, queued: 1, claimed: 0, claimed_today: 1, daily_budget: 60 });
    expect(typeof status.body.last_seen_at).toBe('string');
  });
});
