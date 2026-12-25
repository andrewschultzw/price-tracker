import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { getTrackerById } from '../db/queries.js';
import { extractPrice } from '../scraper/extractor.js';
import { ScrapeError } from '../scraper/retry.js';
import { ShopifyThrottledError } from '../scraper/shopify-pool.js';

// Stub the immediate-scrape side effect that POST /:id/urls triggers.
// We're testing the route, not the scraper.
vi.mock('../scheduler/cron.js', () => ({
  checkTracker: vi.fn().mockResolvedValue(undefined),
  enqueueSellerCheck: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn().mockResolvedValue({ price: 0, currency: 'USD', strategy: 'stub', finalUrl: '' }),
}));

// Lazy-import the routes after the mocks are in place.
async function makeApp(): Promise<express.Express> {
  const trackerRoutes = (await import('./trackers.js')).default;
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/trackers', authMiddleware, trackerRoutes);
  return app;
}

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'A', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

function seedTracker(userId: number, name = 'T'): number {
  return Number(getDb().prepare(
    `INSERT INTO trackers (name, url, user_id, status, check_interval_minutes, jitter_minutes)
     VALUES (?, 'https://amazon.com/dp/X', ?, 'active', 60, 0)`,
  ).run(name, userId).lastInsertRowid);
}

function seedTrackerUrl(trackerId: number, url = 'https://amazon.com/dp/Y', position = 1): number {
  return Number(getDb().prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position) VALUES (?, ?, ?)`,
  ).run(trackerId, url, position).lastInsertRowid);
}

function authCookie(userId: number, role: 'user' | 'admin' = 'user'): string {
  const token = sessionToken({ userId, email: 'x@x.com', role });
  return `access_token=${token}`;
}

describe('POST /api/trackers/:id/check — the check itself failing', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
  });

  it('sends a generic 500 and logs the detail, never the raw error', async () => {
    const { checkTracker } = await import('../scheduler/cron.js');
    const { logger } = await import('../logger.js');
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    vi.mocked(checkTracker).mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked at /made/up/path.db'));
    try {
      const userId = seedUser('check@example.test');
      const trackerId = seedTracker(userId);

      const res = await request(await makeApp())
        .post(`/api/trackers/${trackerId}/check`)
        .set('Cookie', authCookie(userId));

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Something went wrong running the check. Please try again.' });
      expect(JSON.stringify(res.body)).not.toContain('SQLITE');
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ trackerId, userId, err: expect.any(Error) }),
        'Manual check failed',
      );
    } finally {
      logged.mockRestore();
    }
  });

  it("a failure in the route's own error handling still answers (asyncRoute), not a crash", async () => {
    const { checkTracker } = await import('../scheduler/cron.js');
    const { logger } = await import('../logger.js');
    const { appErrorHandler } = await import('../lib/http-errors.js');
    // The route's catch logs first; that log call failing escapes the catch.
    const logged = vi.spyOn(logger, 'error')
      .mockImplementationOnce(() => { throw new Error('made-up log failure'); })
      .mockImplementation((() => {}) as never);
    vi.mocked(checkTracker).mockRejectedValueOnce(new Error('made-up check failure'));
    try {
      const userId = seedUser('check3@example.test');
      const trackerId = seedTracker(userId);
      const app = await makeApp();
      app.use(appErrorHandler);
      const res = await request(app).post(`/api/trackers/${trackerId}/check`).set('Cookie', authCookie(userId));
      expect(res.status).toBe(500);
    } finally {
      logged.mockRestore();
    }
  });

  it('still returns the tracker when the check works', async () => {
    const userId = seedUser('check2@example.test');
    const trackerId = seedTracker(userId);
    const res = await request(await makeApp())
      .post(`/api/trackers/${trackerId}/check`)
      .set('Cookie', authCookie(userId));
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(trackerId);
  });
});

describe('Tracker API payload — AI fields', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  it('exposes ai_verdict_* and ai_summary fields when populated', () => {
    const db = getDb();
    db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('t@x.com','h','T')`).run();
    const userId = (db.prepare('SELECT id FROM users WHERE email=?').get('t@x.com') as { id: number }).id;
    db.prepare(
      `INSERT INTO trackers (name, url, user_id, threshold_price, status, check_interval_minutes, jitter_minutes, last_price)
       VALUES ('T','https://x',?,100,'active',60,0,80)`
    ).run(userId);
    const trackerId = (db.prepare('SELECT id FROM trackers WHERE name=?').get('T') as { id: number }).id;

    db.prepare(`UPDATE trackers SET
      ai_verdict_tier='BUY', ai_verdict_reason='At low.', ai_verdict_reason_key='at_all_time_low',
      ai_verdict_updated_at=?, ai_summary='Story.', ai_summary_updated_at=?,
      ai_signals_json='{}', ai_failure_count=0
    WHERE id=?`).run(Date.now(), Date.now(), trackerId);

    const t = getTrackerById(trackerId);
    expect(t).toBeDefined();
    expect(t!.ai_verdict_tier).toBe('BUY');
    expect(t!.ai_verdict_reason).toBe('At low.');
    expect(t!.ai_verdict_reason_key).toBe('at_all_time_low');
    expect(t!.ai_verdict_updated_at).toBeGreaterThan(0);
    expect(t!.ai_summary).toBe('Story.');
    expect(t!.ai_summary_updated_at).toBeGreaterThan(0);
    expect(t!.ai_signals_json).toBe('{}');
    expect(t!.ai_failure_count).toBe(0);
  });

  it('AI fields are null on a fresh tracker', () => {
    const db = getDb();
    db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('t@x.com','h','T')`).run();
    const userId = (db.prepare('SELECT id FROM users WHERE email=?').get('t@x.com') as { id: number }).id;
    db.prepare(
      `INSERT INTO trackers (name, url, user_id, threshold_price, status, check_interval_minutes, jitter_minutes)
       VALUES ('T','https://x',?,100,'active',60,0)`
    ).run(userId);
    const trackerId = (db.prepare('SELECT id FROM trackers WHERE name=?').get('T') as { id: number }).id;

    const t = getTrackerById(trackerId);
    expect(t).toBeDefined();
    expect(t!.ai_verdict_tier).toBeNull();
    expect(t!.ai_verdict_reason).toBeNull();
    expect(t!.ai_verdict_reason_key).toBeNull();
    expect(t!.ai_verdict_updated_at).toBeNull();
    expect(t!.ai_summary).toBeNull();
    expect(t!.ai_summary_updated_at).toBeNull();
    expect(t!.ai_signals_json).toBeNull();
    expect(t!.ai_failure_count).toBe(0); // default 0 from migration v8
  });
});

describe('POST /api/trackers/:id/urls — condition handling', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  it("defaults to 'new' when condition is omitted", async () => {
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const app = await makeApp();
    const res = await request(app)
      .post(`/api/trackers/${t}/urls`)
      .set('Cookie', authCookie(u))
      .send({ url: 'https://newegg.com/p/Y' });
    expect(res.status).toBe(201);
    const sellers = res.body as Array<{ url: string; condition: string }>;
    const newSeller = sellers.find(s => s.url === 'https://newegg.com/p/Y');
    expect(newSeller).toBeDefined();
    expect(newSeller!.condition).toBe('new');
  });

  it("persists condition='warehouse' when supplied", async () => {
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const app = await makeApp();
    const res = await request(app)
      .post(`/api/trackers/${t}/urls`)
      .set('Cookie', authCookie(u))
      .send({ url: 'https://amazon.com/warehouse/X', condition: 'warehouse' });
    expect(res.status).toBe(201);
    const sellers = res.body as Array<{ url: string; condition: string }>;
    const newSeller = sellers.find(s => s.url === 'https://amazon.com/warehouse/X');
    expect(newSeller!.condition).toBe('warehouse');
  });

  it('saves the link without the spaces copied around it', async () => {
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const res = await request(await makeApp())
      .post(`/api/trackers/${t}/urls`)
      .set('Cookie', authCookie(u))
      .send({ url: ' \u00a0https://shop.example/p/Y\n' });
    expect(res.status).toBe(201);
    expect((res.body as Array<{ url: string }>).map(s => s.url)).toContain('https://shop.example/p/Y');
  });

  it('checks the new seller through the scrape queue (dedupe with ticks), ahead of them, and as its first check', async () => {
    const { enqueueSellerCheck } = await import('../scheduler/cron.js');
    vi.mocked(enqueueSellerCheck).mockClear();
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const app = await makeApp();
    const res = await request(app)
      .post(`/api/trackers/${t}/urls`)
      .set('Cookie', authCookie(u))
      .send({ url: 'https://newegg.com/p/Q' });
    expect(res.status).toBe(201);
    const added = (res.body as Array<{ id: number; url: string }>).find(s => s.url === 'https://newegg.com/p/Q')!;
    // Its alerts go out after the reply (a slow receiver can't hold the add).
    expect(enqueueSellerCheck).toHaveBeenCalledWith(added.id, true, { alertsInBackground: true, counts: true });
  });

  it('still answers 201 when the immediate check fails', async () => {
    const { enqueueSellerCheck } = await import('../scheduler/cron.js');
    vi.mocked(enqueueSellerCheck).mockRejectedValueOnce(new Error('boom'));
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const res = await request(await makeApp())
      .post(`/api/trackers/${t}/urls`)
      .set('Cookie', authCookie(u))
      .send({ url: 'https://newegg.com/p/R' });
    expect(res.status).toBe(201);
  });

  it('returns 400 when condition value is not in the allowed enum', async () => {
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const app = await makeApp();
    const res = await request(app)
      .post(`/api/trackers/${t}/urls`)
      .set('Cookie', authCookie(u))
      .send({ url: 'https://newegg.com/p/Y', condition: 'used' });
    expect(res.status).toBe(400);
  });
});

describe('PATCH /api/trackers/:id/urls/:urlId — condition update', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  it("updates the condition and returns 204", async () => {
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const urlId = seedTrackerUrl(t);
    const app = await makeApp();
    const res = await request(app)
      .patch(`/api/trackers/${t}/urls/${urlId}`)
      .set('Cookie', authCookie(u))
      .send({ condition: 'refurb' });
    expect(res.status).toBe(204);
    const row = getDb().prepare(`SELECT condition FROM tracker_urls WHERE id = ?`)
      .get(urlId) as { condition: string };
    expect(row.condition).toBe('refurb');
  });

  it('returns 400 on invalid condition value', async () => {
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const urlId = seedTrackerUrl(t);
    const app = await makeApp();
    const res = await request(app)
      .patch(`/api/trackers/${t}/urls/${urlId}`)
      .set('Cookie', authCookie(u))
      .send({ condition: 'used' });
    expect(res.status).toBe(400);
  });

  it("returns 404 when the URL belongs to another user's tracker (no cross-user updates)", async () => {
    const u1 = seedUser('a@x.com');
    const u2 = seedUser('b@x.com');
    const t1 = seedTracker(u1, 'mine');
    const urlId = seedTrackerUrl(t1);
    const app = await makeApp();
    const res = await request(app)
      .patch(`/api/trackers/${t1}/urls/${urlId}`)
      .set('Cookie', authCookie(u2))
      .send({ condition: 'warehouse' });
    expect(res.status).toBe(404);
    // Ensure DB unchanged.
    const row = getDb().prepare(`SELECT condition FROM tracker_urls WHERE id = ?`)
      .get(urlId) as { condition: string };
    expect(row.condition).toBe('new');
  });

  it('returns 404 when the URL does not exist', async () => {
    const u = seedUser('a@x.com');
    const t = seedTracker(u);
    const app = await makeApp();
    const res = await request(app)
      .patch(`/api/trackers/${t}/urls/999999`)
      .set('Cookie', authCookie(u))
      .send({ condition: 'warehouse' });
    expect(res.status).toBe(404);
  });
});

// A seller id from another user's tracker, passed under the caller's own
// tracker id, must be refused like any other seller the caller doesn't own.
describe("a seller under a tracker id: only that tracker's own sellers", () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  type SellerRow = { id: number; tracker_id: number; url: string; position: number; condition: string };
  const sellers = (): SellerRow[] =>
    getDb().prepare('SELECT id, tracker_id, url, position, condition FROM tracker_urls ORDER BY id').all() as SellerRow[];
  const trackerUrl = (id: number): string =>
    (getDb().prepare('SELECT url FROM trackers WHERE id = ?').get(id) as { url: string }).url;

  /** User A's tracker with a primary and a second seller; user B's tracker with two sellers. */
  function seedTwoUsers() {
    const a = seedUser('a@example.test');
    const b = seedUser('b@example.test');
    const tA = seedTracker(a, 'A tracker');
    const aPrimary = seedTrackerUrl(tA, 'https://amazon.com/dp/X', 0);
    const aSecond = seedTrackerUrl(tA, 'https://store-a.example/p/made-up-item', 1);
    const tB = seedTracker(b, 'B tracker');
    seedTrackerUrl(tB, 'https://amazon.com/dp/X', 0);
    seedTrackerUrl(tB, 'https://store-b.example/p/made-up-item', 1);
    return { a, b, tA, aPrimary, aSecond, tB };
  }

  it("DELETE: B can't delete A's seller through B's own tracker id", async () => {
    const { b, aSecond, tB } = seedTwoUsers();
    const before = sellers();

    const res = await request(await makeApp())
      .delete(`/api/trackers/${tB}/urls/${aSecond}`)
      .set('Cookie', authCookie(b));

    expect(res.status).toBe(404);
    expect(sellers()).toEqual(before);
  });

  it("DELETE: B can't delete A's primary seller through B's own tracker id, so A's URL stays", async () => {
    const { b, tA, aPrimary, tB } = seedTwoUsers();
    const before = sellers();

    const res = await request(await makeApp())
      .delete(`/api/trackers/${tB}/urls/${aPrimary}`)
      .set('Cookie', authCookie(b));

    expect(res.status).toBe(404);
    expect(sellers()).toEqual(before);
    expect(trackerUrl(tA)).toBe('https://amazon.com/dp/X');
  });

  it("DELETE: B can't delete A's seller through A's tracker id either", async () => {
    const { b, tA, aSecond } = seedTwoUsers();
    const before = sellers();

    const res = await request(await makeApp())
      .delete(`/api/trackers/${tA}/urls/${aSecond}`)
      .set('Cookie', authCookie(b));

    expect(res.status).toBe(404);
    expect(sellers()).toEqual(before);
  });

  it('DELETE: the owner still deletes their own seller, and a deleted primary is still replaced', async () => {
    const { a, tA, aPrimary, aSecond } = seedTwoUsers();

    const res = await request(await makeApp())
      .delete(`/api/trackers/${tA}/urls/${aPrimary}`)
      .set('Cookie', authCookie(a));

    expect(res.status).toBe(200);
    expect(sellers().filter(s => s.tracker_id === tA)).toEqual([
      { id: aSecond, tracker_id: tA, url: 'https://store-a.example/p/made-up-item', position: 0, condition: 'new' },
    ]);
    expect(trackerUrl(tA)).toBe('https://store-a.example/p/made-up-item');
  });

  it("PATCH condition: B can't change A's seller through B's own tracker id", async () => {
    const { b, aSecond, tB } = seedTwoUsers();
    const before = sellers();

    const res = await request(await makeApp())
      .patch(`/api/trackers/${tB}/urls/${aSecond}`)
      .set('Cookie', authCookie(b))
      .send({ condition: 'refurb' });

    expect(res.status).toBe(404);
    expect(sellers()).toEqual(before);
  });
});

async function makeAppWithUser(userId: number): Promise<express.Express> {
  const trackerRoutes = (await import('./trackers.js')).default;
  const app = express();
  app.use(express.json());
  app.use('/api/trackers', (req, _res, next) => {
    (req as { user?: { userId: number; role: string } }).user = { userId, role: 'user' };
    next();
  }, trackerRoutes);
  return app;
}

function seedUserAndTracker(): { userId: number; trackerId: number } {
  const db = getDb();
  const userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('t@x.com','h','T','user',1)`
  ).run().lastInsertRowid);
  const trackerId = Number(db.prepare(
    `INSERT INTO trackers (name, url, user_id, threshold_price, status, check_interval_minutes, jitter_minutes)
     VALUES ('T','https://x.example/p',?,100,'active',60,0)`
  ).run(userId).lastInsertRowid);
  // Backing tracker_urls row keeps the seller list non-empty for any later call.
  db.prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position) VALUES (?, 'https://x.example/p', 0)`
  ).run(trackerId);
  return { userId, trackerId };
}

describe('PUT /api/trackers/:id refuses url', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  const row = (trackerId: number) => ({
    tracker: getDb().prepare('SELECT url, name FROM trackers WHERE id = ?').get(trackerId),
    sellers: getDb().prepare('SELECT url FROM tracker_urls WHERE tracker_id = ? ORDER BY id').all(trackerId),
  });

  it.each([
    ['a new link', { url: 'https://shop.example/products/made-up-other' }],
    ['a link with other changes', { url: 'https://shop.example/products/made-up-other', name: 'Renamed' }],
    ['an empty or odd value', { url: '' }],
    ['null', { url: null }],
  ])('%s: a 400 that points to the sellers endpoints, and nothing changes', async (_name, body) => {
    const { userId, trackerId } = seedUserAndTracker();
    const before = row(trackerId);
    const res = await request(await makeAppWithUser(userId)).put(`/api/trackers/${trackerId}`).send(body);
    const { PUT_URL_REFUSED } = await import('./trackers.js');
    expect(res.status).toBe(400);
    expect(res.body).toEqual(PUT_URL_REFUSED);
    expect(res.body.error).toContain('POST /api/trackers/:id/urls');
    expect(row(trackerId)).toEqual(before);
  });

  it('a PUT without url still works', async () => {
    const { userId, trackerId } = seedUserAndTracker();
    const res = await request(await makeAppWithUser(userId)).put(`/api/trackers/${trackerId}`).send({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Renamed');
  });
});

describe('Doorbuster — PUT /api/trackers/:id', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  it('accepts all three doorbuster fields and persists them', async () => {
    const { userId, trackerId } = seedUserAndTracker();
    const start = '2026-11-28T05:00:00.000Z';
    const end = '2026-11-29T01:00:00.000Z';
    const res = await request(await makeAppWithUser(userId))
      .put(`/api/trackers/${trackerId}`)
      .send({
        doorbuster_start_at: start,
        doorbuster_end_at: end,
        doorbuster_interval_minutes: 3,
      });
    expect(res.status).toBe(200);
    expect(res.body.doorbuster_start_at).toBe(start);
    expect(res.body.doorbuster_end_at).toBe(end);
    expect(res.body.doorbuster_interval_minutes).toBe(3);

    // Round-trip: GET also returns them.
    const get = await request(await makeAppWithUser(userId)).get(`/api/trackers/${trackerId}`);
    expect(get.status).toBe(200);
    expect(get.body.doorbuster_start_at).toBe(start);
    expect(get.body.doorbuster_end_at).toBe(end);
    expect(get.body.doorbuster_interval_minutes).toBe(3);
  });

  it('rejects mixed state — only doorbuster_start_at set → 400', async () => {
    const { userId, trackerId } = seedUserAndTracker();
    const res = await request(await makeAppWithUser(userId))
      .put(`/api/trackers/${trackerId}`)
      .send({ doorbuster_start_at: '2026-11-28T00:00:00Z' });
    expect(res.status).toBe(400);
  });

  it('rejects mixed state — start + end set, interval missing → 400', async () => {
    const { userId, trackerId } = seedUserAndTracker();
    const res = await request(await makeAppWithUser(userId))
      .put(`/api/trackers/${trackerId}`)
      .send({
        doorbuster_start_at: '2026-11-28T00:00:00Z',
        doorbuster_end_at: '2026-11-28T20:00:00Z',
      });
    expect(res.status).toBe(400);
  });

  it('all three set to null → 200, clears them (round-trip null check)', async () => {
    const { userId, trackerId } = seedUserAndTracker();
    // First, set them.
    await request(await makeAppWithUser(userId))
      .put(`/api/trackers/${trackerId}`)
      .send({
        doorbuster_start_at: '2026-11-28T00:00:00Z',
        doorbuster_end_at: '2026-11-28T20:00:00Z',
        doorbuster_interval_minutes: 3,
      });
    // Then clear them by passing all three as null.
    const res = await request(await makeAppWithUser(userId))
      .put(`/api/trackers/${trackerId}`)
      .send({
        doorbuster_start_at: null,
        doorbuster_end_at: null,
        doorbuster_interval_minutes: null,
      });
    expect(res.status).toBe(200);
    expect(res.body.doorbuster_start_at).toBeNull();
    expect(res.body.doorbuster_end_at).toBeNull();
    expect(res.body.doorbuster_interval_minutes).toBeNull();
  });

  it('rejects doorbuster_interval_minutes < 1', async () => {
    const { userId, trackerId } = seedUserAndTracker();
    const res = await request(await makeAppWithUser(userId))
      .put(`/api/trackers/${trackerId}`)
      .send({
        doorbuster_start_at: '2026-11-28T00:00:00Z',
        doorbuster_end_at: '2026-11-28T20:00:00Z',
        doorbuster_interval_minutes: 0,
      });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/trackers/search', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  it('returns matching trackers for q=samsung', async () => {
    const u = seedUser('a@x.com');
    seedTracker(u, 'Samsung 990 Pro 4TB');
    seedTracker(u, 'WD Red 10TB');
    const app = await makeApp();
    const res = await request(app)
      .get('/api/trackers/search?q=samsung')
      .set('Cookie', authCookie(u));
    expect(res.status).toBe(200);
    expect(res.body.query).toBe('samsung');
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0].name).toBe('Samsung 990 Pro 4TB');
  });

  it('returns 400 when q is missing', async () => {
    const u = seedUser('a@x.com');
    const app = await makeApp();
    const res = await request(app)
      .get('/api/trackers/search')
      .set('Cookie', authCookie(u));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/q is required/);
  });

  it('respects the limit query parameter', async () => {
    const u = seedUser('a@x.com');
    for (let i = 0; i < 5; i++) seedTracker(u, `Monitor ${i}`);
    const app = await makeApp();
    const res = await request(app)
      .get('/api/trackers/search?q=monitor&limit=2')
      .set('Cookie', authCookie(u));
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(2);
  });

  it('does not return another user\'s trackers', async () => {
    const u1 = seedUser('a@x.com');
    const u2 = seedUser('b@x.com');
    seedTracker(u1, 'Samsung A');
    seedTracker(u2, 'Samsung B');
    const app = await makeApp();
    const res = await request(app)
      .get('/api/trackers/search?q=samsung')
      .set('Cookie', authCookie(u1));
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0].name).toBe('Samsung A');
  });
});

describe('POST /api/trackers/test-scrape — failure messages', () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  const URL = 'https://shop.example/products/widget';
  const BLOCKED = "This store blocks automated requests, so Price Tracker can't read this page.";

  async function scrapeFailing(err: unknown) {
    vi.mocked(extractPrice).mockRejectedValueOnce(err);
    const u = seedUser('a@x.com');
    const app = await makeApp();
    return request(app).post('/api/trackers/test-scrape').set('Cookie', authCookie(u)).send({ url: URL });
  }

  it('a page that was read: its price, not the address of its picture', async () => {
    vi.mocked(extractPrice).mockResolvedValueOnce({
      price: 45, currency: 'USD', strategy: 'json-ld', finalUrl: URL, title: 'Widget',
      picture: { url: 'https://cdn.shop.example/widget.jpg', fromProduct: true },
    });
    const app = await makeApp();
    const res = await request(app).post('/api/trackers/test-scrape').set('Cookie', authCookie(seedUser('a@x.com'))).send({ url: URL });
    expect(res.body).toMatchObject({ price: 45, title: 'Widget' });
    expect(res.text).not.toContain('widget.jpg');
  });

  it.each([
    ['403', new ScrapeError(`HTTP 403 from ${URL}`, false, 403, false, 'blocked')],
    ['429', new ScrapeError(`HTTP 429 from ${URL}`, false, 429, false, 'blocked')],
    ['WAF', new ScrapeError(`Retailer WAF blocked request to ${URL} (HTTP 403)`, false, 403, true, 'blocked')],
    ['challenge page', new ScrapeError(`Bot check / captcha page detected for ${URL}`, true, undefined, false, 'captcha')],
  ])('%s → the plain "store blocks automatic checks" message, no raw status or URL', async (_label, err) => {
    const res = await scrapeFailing(err);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe(BLOCKED);
    expect(['blocked', 'captcha']).toContain(res.body.kind);
    expect(res.body.error).not.toContain('HTTP');
    expect(res.body.error).not.toContain(URL);
  });

  it('404 reads as not found, distinct from blocked', async () => {
    const res = await scrapeFailing(new ScrapeError(`HTTP 404 from ${URL}`, false, 404, false, 'listing_gone'));
    expect(res.status).toBe(422);
    expect(res.body.kind).toBe('listing_gone');
    expect(res.body.error).toMatch(/wasn't found/);
  });

  it('a network error reads as unreachable, distinct from blocked', async () => {
    const res = await scrapeFailing(
      new ScrapeError(`Failed to load ${URL}: net::ERR_NAME_NOT_RESOLVED`, true, undefined, false, 'network'),
    );
    expect(res.body.kind).toBe('network');
    expect(res.body.error).toMatch(/Couldn't load this page/);
  });

  it('an untagged, non-scrape error is still a plain message', async () => {
    const res = await scrapeFailing(new Error('Target page, context or browser has been closed'));
    expect(res.status).toBe(422);
    expect(res.body.kind).toBe('network');
    expect(res.body.error).not.toMatch(/Target page/);
  });

  it('a Shopify pool deferral keeps its own message, not the "blocks automated requests" one', async () => {
    const res = await scrapeFailing(new ShopifyThrottledError(Date.UTC(2026, 0, 2, 15, 42)));
    expect(res.status).toBe(422);
    expect(res.body.kind).toBe('shopify_limited');
    expect(res.body.retry_at).toBe('2026-01-02T15:42:00Z');
    expect(res.body.error).toBe("Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z.");
    expect(res.body.error).not.toBe(BLOCKED);
  });
});

describe('POST /api/trackers/test-scrape — hosts the patient browser reads', () => {
  // All values are made up.
  const BOX_URL = 'https://www.boxstore.example/p/widget/123';

  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    vi.mocked(extractPrice).mockClear();
    vi.stubEnv('BROWSER_BOX_ENABLED', 'true');
    vi.stubEnv('BROWSER_BOX_TOKEN_SHA256', 'a'.repeat(64));
    vi.stubEnv('BROWSER_BOX_HOSTS', 'boxstore.example');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function preview(role: 'user' | 'admin', url = BOX_URL) {
    const u = seedUser('a@x.com');
    // authMiddleware takes the role from the row, not the token.
    getDb().prepare('UPDATE users SET role = ? WHERE id = ?').run(role, u);
    const app = await makeApp();
    return request(app).post('/api/trackers/test-scrape').set('Cookie', authCookie(u, role)).send({ url });
  }

  it('says the patient browser reads it, without loading the page from the server', async () => {
    const res = await preview('admin');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ browserBox: true });
    expect(extractPrice).not.toHaveBeenCalled();
  });

  it("loads the page as usual for another user's preview (the box only reads admin trackers)", async () => {
    const res = await preview('user');
    expect(res.status).toBe(200);
    expect(res.body.browserBox).toBeUndefined();
    expect(extractPrice).toHaveBeenCalledTimes(1);
  });

  it('loads the page as usual for a host that is not opted in', async () => {
    const res = await preview('admin', 'https://other.example/p/1');
    expect(res.body.browserBox).toBeUndefined();
    expect(extractPrice).toHaveBeenCalledTimes(1);
  });

  it('loads the page as usual while the patient browser is off', async () => {
    vi.stubEnv('BROWSER_BOX_ENABLED', 'false');
    const res = await preview('admin');
    expect(res.body.browserBox).toBeUndefined();
    expect(extractPrice).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/trackers/test-scrape — the price's currency is its store's", () => {
  beforeEach(() => {
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });

  async function preview(url: string) {
    const u = seedUser('a@x.com');
    const app = await makeApp();
    return request(app).post('/api/trackers/test-scrape').set('Cookie', authCookie(u)).send({ url });
  }

  it('the page read decides (a link that led to a UK store is in pounds), not the reading', async () => {
    vi.mocked(extractPrice).mockResolvedValueOnce({
      price: 24.5, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://www.ebay.co.uk/itm/123456789', title: null,
    });
    const res = await preview('https://go.example/r/made-up-1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ price: 24.5, currency: 'GBP' });
  });

  it('a CSS-selector read: where its load landed (readOnUrl) decides', async () => {
    vi.mocked(extractPrice).mockResolvedValueOnce({
      price: 24.5, currency: 'USD', strategy: 'css-selector', finalUrl: 'https://go.example/r/made-up-2',
      readOnUrl: 'https://www.ebay.de/itm/987654321', title: null,
    });
    const res = await preview('https://go.example/r/made-up-2');
    expect(res.body).toMatchObject({ price: 24.5, currency: 'EUR' });
  });

  it('a US store stays in dollars', async () => {
    vi.mocked(extractPrice).mockResolvedValueOnce({
      price: 24.5, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://shop.example/p/1', title: null,
    });
    const res = await preview('https://shop.example/p/1');
    expect(res.body).toMatchObject({ price: 24.5, currency: 'USD' });
  });

  it('an out-of-stock page has no price and no currency', async () => {
    vi.mocked(extractPrice).mockResolvedValueOnce({ outOfStock: true, finalUrl: 'https://www.ebay.co.uk/itm/1', title: null });
    const res = await preview('https://www.ebay.co.uk/itm/1');
    expect(res.body.outOfStock).toBe(true);
    expect(res.body.currency).toBeUndefined();
  });
});
