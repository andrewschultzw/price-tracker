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
import { createIntent } from '../db/purchase-intents.js';
import { buyRouter } from './buy.js';
import { logger } from '../logger.js';
import { appErrorHandler } from '../lib/http-errors.js';

// ── helpers ──────────────────────────────────────────────────────────────────

function seedUser(email: string): number {
  return Number(
    getDb()
      .prepare(
        `INSERT INTO users (email, password_hash, display_name, role, is_active)
         VALUES (?, 'h', 'A', 'user', 1)`,
      )
      .run(email).lastInsertRowid,
  );
}

function seedTracker(userId: number): number {
  return Number(
    getDb()
      .prepare(
        `INSERT INTO trackers (name, url, user_id, status, check_interval_minutes, jitter_minutes, last_price)
         VALUES ('T', 'https://amazon.com/dp/X', ?, 'active', 60, 0, 99.99)`,
      )
      .run(userId).lastInsertRowid,
  );
}

/** Produce a Set-Cookie value accepted by supertest `.set('Cookie', ...)`. */
function authCookie(userId: number, role: 'user' | 'admin' = 'user'): string {
  const token = sessionToken({ userId, email: 'x@x.com', role });
  return `access_token=${token}`;
}

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/buy', authMiddleware, buyRouter);
  return app;
}

// ── test setup ────────────────────────────────────────────────────────────────

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── helpers for a canonical "armed" intent ────────────────────────────────────

function seedArmedIntent(trackerId: number) {
  return createIntent({
    tracker_id: trackerId,
    tracker_url_id: null,
    asin: 'B09TESTTEST',
    price_at_arm: 49.99,
    threshold_at_arm: 55.0,
    quantity: 2,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(), // 24 h from now
  });
}

// ── GET /api/buy/:token ────────────────────────────────────────────────────────

describe('GET /api/buy/:token', () => {
  it('returns the order summary with buyUrl=null for an armed intent', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);

    const res = await request(makeApp())
      .get(`/api/buy/${intent.token}`)
      .set('Cookie', authCookie(userId));

    expect(res.status).toBe(200);
    expect(res.body.intent.status).toBe('armed');
    expect(res.body.intent.asin).toBe('B09TESTTEST');
    expect(res.body.intent.price_at_arm).toBe(49.99);
    expect(res.body.intent.quantity).toBe(2);
    expect(res.body.tracker.id).toBe(trackerId);
    // buy URL is null while the intent is still armed
    expect(res.body.buyUrl).toBeNull();
  });

  it('returns 404 for an unknown token', async () => {
    const userId = seedUser('a@b.com');
    const res = await request(makeApp())
      .get('/api/buy/completely-bogus-token')
      .set('Cookie', authCookie(userId));
    expect(res.status).toBe(404);
  });

  it('returns 401 when unauthenticated', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);
    const res = await request(makeApp()).get(`/api/buy/${intent.token}`);
    expect(res.status).toBe(401);
  });

  // ── Security: cross-user 404 ──────────────────────────────────────────────
  // User B is authenticated but the intent belongs to user A's tracker.
  // The server must return 404 — not 403, not the real intent data.
  it('returns 404 (not 403) when a different authenticated user requests the token', async () => {
    const userA = seedUser('a@b.com');
    const userB = seedUser('b@b.com');
    const trackerOfA = seedTracker(userA);
    const intent = seedArmedIntent(trackerOfA);

    // Authenticate as user B, who does NOT own the tracker.
    const res = await request(makeApp())
      .get(`/api/buy/${intent.token}`)
      .set('Cookie', authCookie(userB));

    expect(res.status).toBe(404);
    // Must not leak the intent payload
    expect(res.body.asin).toBeUndefined();
    expect(res.body.intent).toBeUndefined();
  });
});

// ── POST /api/buy/:token/approve ──────────────────────────────────────────────

describe('POST /api/buy/:token/approve', () => {
  it('approves the intent and returns a buyUrl containing the ASIN', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);

    const res = await request(makeApp())
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));

    expect(res.status).toBe(200);
    expect(res.body.buyUrl).toMatch(/B09TESTTEST/);
    expect(res.body.buyUrl).toContain('amazon.com');
  });

  it('is idempotent — a second approve on an already-approved intent returns 200', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);

    const app = makeApp();
    await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));
    const second = await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));

    expect(second.status).toBe(200);
    expect(second.body.buyUrl).toMatch(/B09TESTTEST/);
  });

  it('returns 404 when a different user tries to approve', async () => {
    const userA = seedUser('a@b.com');
    const userB = seedUser('b@b.com');
    const trackerOfA = seedTracker(userA);
    const intent = seedArmedIntent(trackerOfA);

    const res = await request(makeApp())
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userB));

    expect(res.status).toBe(404);
  });

  it('returns 409 when trying to approve a resolved intent', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);
    const app = makeApp();

    // approve then resolve as not_completed to reach a terminal state
    await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));
    await request(app)
      .post(`/api/buy/${intent.token}/resolve`)
      .set('Cookie', authCookie(userId))
      .send({ outcome: 'not_completed' });

    const res = await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));

    expect(res.status).toBe(409);
  });
});

// ── POST /api/buy/:token/resolve ──────────────────────────────────────────────

describe('POST /api/buy/:token/resolve', () => {
  it('happy path: approve then resolve purchased → status=purchased, purchase row exists', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);
    const app = makeApp();

    // Step 1: approve
    const approveRes = await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));
    expect(approveRes.status).toBe(200);

    // Step 2: resolve as purchased
    const resolveRes = await request(app)
      .post(`/api/buy/${intent.token}/resolve`)
      .set('Cookie', authCookie(userId))
      .send({ outcome: 'purchased' });

    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.intent.status).toBe('purchased');
    expect(resolveRes.body.purchase).toBeDefined();
    expect(resolveRes.body.purchase.tracker_id).toBe(trackerId);

    // Verify a purchases row was actually inserted
    const row = getDb()
      .prepare('SELECT * FROM purchases WHERE tracker_id = ?')
      .get(trackerId);
    expect(row).toBeTruthy();
  });

  it('resolve not_completed → status=not_completed, no purchase row', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);
    const app = makeApp();

    await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));

    const res = await request(app)
      .post(`/api/buy/${intent.token}/resolve`)
      .set('Cookie', authCookie(userId))
      .send({ outcome: 'not_completed' });

    expect(res.status).toBe(200);
    expect(res.body.intent.status).toBe('not_completed');
    expect(res.body.purchase).toBeUndefined();

    const row = getDb()
      .prepare('SELECT * FROM purchases WHERE tracker_id = ?')
      .get(trackerId);
    expect(row).toBeFalsy();
  });

  it('returns 409 when resolving an intent that is still armed (not approved)', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);

    // Do NOT approve first — intent stays armed.
    const res = await request(makeApp())
      .post(`/api/buy/${intent.token}/resolve`)
      .set('Cookie', authCookie(userId))
      .send({ outcome: 'purchased' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/armed/);
  });

  it('returns 400 for an invalid outcome value', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);
    const app = makeApp();

    await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userId));

    const res = await request(app)
      .post(`/api/buy/${intent.token}/resolve`)
      .set('Cookie', authCookie(userId))
      .send({ outcome: 'refunded' }); // not a valid enum value

    expect(res.status).toBe(400);
  });

  it('returns 404 when a different user tries to resolve', async () => {
    const userA = seedUser('a@b.com');
    const userB = seedUser('b@b.com');
    const trackerOfA = seedTracker(userA);
    const intent = seedArmedIntent(trackerOfA);
    const app = makeApp();

    // Approve as owner first so the intent is approvable state
    await request(app)
      .post(`/api/buy/${intent.token}/approve`)
      .set('Cookie', authCookie(userA));

    // Attempt to resolve as different user B
    const res = await request(app)
      .post(`/api/buy/${intent.token}/resolve`)
      .set('Cookie', authCookie(userB))
      .send({ outcome: 'purchased' });

    expect(res.status).toBe(404);
  });
});

// ── what the owner paid ───────────────────────────────────────────────────────

describe('POST /api/buy/:token/resolve: the price the owner paid', () => {
  const purchases = (trackerId: number) => getDb()
    .prepare('SELECT purchase_price, quantity FROM purchases WHERE tracker_id = ?')
    .all(trackerId) as { purchase_price: number; quantity: number }[];

  async function approved() {
    const userId = seedUser('pat@example.test');
    const trackerId = seedTracker(userId);
    const intent = seedArmedIntent(trackerId);
    const app = makeApp();
    expect((await request(app).post(`/api/buy/${intent.token}/approve`).set('Cookie', authCookie(userId))).status).toBe(200);
    const resolve = (body: object) => request(app)
      .post(`/api/buy/${intent.token}/resolve`).set('Cookie', authCookie(userId)).send(body);
    return { userId, trackerId, intent, resolve };
  }

  it('records the price given, per unit, with the intent quantity', async () => {
    const { trackerId, resolve } = await approved();
    const res = await resolve({ outcome: 'purchased', purchase_price: 52.49 });
    expect(res.status).toBe(200);
    expect(res.body.purchase.purchase_price).toBe(52.49);
    expect(purchases(trackerId)).toEqual([{ purchase_price: 52.49, quantity: 2 }]);
  });

  it('without a price, records the price the intent armed at (an older client)', async () => {
    const { trackerId, resolve } = await approved();
    expect((await resolve({ outcome: 'purchased' })).status).toBe(200);
    expect(purchases(trackerId)).toEqual([{ purchase_price: 49.99, quantity: 2 }]);
  });

  it('a price of 0 is recorded (a free item), not taken for "none"', async () => {
    const { trackerId, resolve } = await approved();
    expect((await resolve({ outcome: 'purchased', purchase_price: 0 })).status).toBe(200);
    expect(purchases(trackerId)).toEqual([{ purchase_price: 0, quantity: 2 }]);
  });

  it.each([
    ['negative', -1],
    ['too large', 1_000_001],
    ['a string', '52.49'],
    ['null', null],
  ])('refuses a price that is %s (400), and records nothing', async (_label, price) => {
    const { trackerId, intent, resolve } = await approved();
    expect((await resolve({ outcome: 'purchased', purchase_price: price })).status).toBe(400);
    expect(purchases(trackerId)).toEqual([]);
    const status = (getDb().prepare('SELECT status FROM purchase_intents WHERE id = ?').get(intent.id) as { status: string }).status;
    expect(status).toBe('approved');
  });

  it('rounds the price to the cent', async () => {
    const { trackerId, resolve } = await approved();
    expect((await resolve({ outcome: 'purchased', purchase_price: 52.4999 })).status).toBe(200);
    expect(purchases(trackerId)).toEqual([{ purchase_price: 52.5, quantity: 2 }]);
  });

  it('refuses an unknown key sent with purchased (400), and records nothing', async () => {
    const { trackerId, resolve } = await approved();
    expect((await resolve({ outcome: 'purchased', purchase_price: 1, extra: 1 })).status).toBe(400);
    expect(purchases(trackerId)).toEqual([]);
  });

  it('refuses a price sent with not_completed (400), and changes nothing', async () => {
    const { trackerId, intent, resolve } = await approved();
    expect((await resolve({ outcome: 'not_completed', purchase_price: 10 })).status).toBe(400);
    expect(purchases(trackerId)).toEqual([]);
    const status = (getDb().prepare('SELECT status FROM purchase_intents WHERE id = ?').get(intent.id) as { status: string }).status;
    expect(status).toBe('approved');
  });

  it('two resolves at once with an edited price record exactly one purchase, at that price', async () => {
    const { trackerId, resolve } = await approved();
    const [a, b] = await Promise.all([
      resolve({ outcome: 'purchased', purchase_price: 47.25 }),
      resolve({ outcome: 'purchased', purchase_price: 47.25 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(purchases(trackerId)).toEqual([{ purchase_price: 47.25, quantity: 2 }]);
  });

  // The route answers a resolved intent itself; its catch is for a write
  // that fails after that check. A trigger makes the database refuse it.
  const refuseIntentUpdates = () => getDb().exec(
    "CREATE TRIGGER refuse_intent_update BEFORE UPDATE ON purchase_intents BEGIN SELECT RAISE(ABORT, 'refused for the test'); END",
  );

  it.each([
    ['resolve', (r: Awaited<ReturnType<typeof approved>>) => r.resolve({ outcome: 'purchased', purchase_price: 47.25 })],
    ['approve', (r: Awaited<ReturnType<typeof approved>>) => request(makeApp())
      .post(`/api/buy/${r.intent.token}/approve`).set('Cookie', authCookie(r.userId))],
  ])('a failed %s write: a generic 409, logged with the intent and tracker ids, never the token', async (step, send) => {
    const warn = vi.spyOn(logger, 'warn');
    const r = await approved();
    if (step === 'approve') getDb().prepare("UPDATE purchase_intents SET status = 'armed' WHERE id = ?").run(r.intent.id);
    refuseIntentUpdates();

    const res = await send(r);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'intent state changed; please reload' });
    expect(purchases(r.trackerId)).toEqual([]);
    const call = warn.mock.calls.find(c => typeof c[1] === 'string' && c[1].startsWith(`buy: ${step} failed`));
    expect(call?.[0]).toMatchObject({ intent_id: r.intent.id, tracker_id: r.trackerId });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(r.intent.token);
  });
});

describe('the token never reaches a log line through the path', () => {
  function wiredApp(): express.Express {
    // As index.ts wires it: body parsing for every route, the error handler last.
    const app = makeApp();
    app.use(appErrorHandler);
    return app;
  }

  it('a malformed JSON body to /api/buy/<token>/resolve: a 400, logged with the token redacted', async () => {
    const userId = seedUser('pat@example.test');
    const intent = seedArmedIntent(seedTracker(userId));
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    const res = await request(wiredApp())
      .post(`/api/buy/${intent.token}/resolve`).set('Cookie', authCookie(userId))
      .set('Content-Type', 'application/json').send('{"outcome":"purchased","purchase_price":NaN}');
    expect(res.status).toBe(400);
    const call = warn.mock.calls.find(c => c[1] === 'Request rejected');
    expect((call?.[0] as { path: string }).path).toBe('/api/buy/[redacted]/resolve');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(intent.token);
  });

  it('a fault inside the route (its database read): a 500, logged with the token redacted', async () => {
    const userId = seedUser('pat@example.test');
    const intent = seedArmedIntent(seedTracker(userId));
    getDb().exec('DROP TABLE purchase_intents');
    const error = vi.spyOn(logger, 'error').mockImplementation((() => {}) as never);
    const res = await request(wiredApp()).get(`/api/buy/${intent.token}`).set('Cookie', authCookie(userId));
    expect(res.status).toBe(500);
    const call = error.mock.calls.find(c => c[1] === 'Request failed');
    expect((call?.[0] as { path: string }).path).toBe('/api/buy/[redacted]');
    expect(JSON.stringify(error.mock.calls)).not.toContain(intent.token);
  });
});
