import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createPurchase, createUserApiToken } from '../db/queries.js';
import { getUserById } from '../db/user-queries.js';
import { sessionTokenForUser } from '../auth/sessions.test-support.js';
import { createApp } from '../app.js';

// Through the real app, so the sign-in in front of the route is part of the test.

let app: ReturnType<typeof createApp>;
let userId: number;

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'A', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

/** One item, first seen at $100. */
function seedTracker(name = 'T', url = 'https://shop.example/x'): number {
  const id = Number(getDb().prepare(
    `INSERT INTO trackers (name, url, user_id, status, check_interval_minutes, jitter_minutes, last_price)
     VALUES (?, ?, ?, 'active', 60, 0, 50)`,
  ).run(name, url, userId).lastInsertRowid);
  getDb().prepare('INSERT INTO price_history (tracker_id, price, scraped_at) VALUES (?, 100, ?)')
    .run(id, '2026-01-01T00:00:00Z');
  return id;
}

const signedIn = (path = '/api/savings') =>
  request(app).get(path).set('Cookie', `access_token=${sessionTokenForUser(getUserById(userId)!)}`);

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  app = createApp();
  userId = seedUser('a@b.example');
});

afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('GET /api/savings', () => {
  it('gives a signed-in user the total of everyone here, not to be kept', async () => {
    createPurchase(
      seedTracker(),
      { purchase_price: 40, quantity: 2, purchased_at: '2026-02-01T00:00:00Z' },
      { keep_watching: false },
    );
    userId = seedUser('other@b.example');

    const res = await signedIn();
    expect(res.status).toBe(200);
    // (100 - 40) * 2 = 120
    expect(res.body.total_saved).toBe(120);
    expect(res.body.purchase_count).toBe(1);
    expect(res.body.since).toMatch(/^2026-/);
    expect(res.body.monthly).toEqual([{ month: '2026-02', saved: 120 }]);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('refuses a visitor, and a sign-in that is no good', async () => {
    createPurchase(seedTracker(), { purchase_price: 40 }, { keep_watching: false });
    for (const cookie of ['', 'access_token=made-up']) {
      const res = await request(app).get('/api/savings').set('Cookie', cookie);
      expect(res.status).toBe(401);
      expect(Object.keys(res.body)).toEqual(['error']);
    }
  });

  it('is gone from its old public address, signed in or not', async () => {
    createPurchase(seedTracker(), { purchase_price: 40 }, { keep_watching: false });
    // Answered like any address that never existed (the app's page, or an
    // error where there is no client build).
    const unknown = await request(app).get('/api/public/no-such-thing');
    for (const res of [await request(app).get('/api/public/savings'), await signedIn('/api/public/savings')]) {
      expect(res.status).toBe(unknown.status);
      expect(res.text).toBe(unknown.text);
      expect(res.text).not.toContain('total_saved');
    }
  });

  it("answers a user's own API key, as other signed-in addresses do", async () => {
    const { token } = createUserApiToken(userId, 'made-up key');
    expect((await request(app).get('/api/savings').set('x-api-key', token)).body.purchase_count).toBe(0);
    expect((await request(app).get('/api/savings').set('x-api-key', `${token}x`)).status).toBe(401);
  });

  it('payload contains no product or retailer fields', async () => {
    createPurchase(seedTracker('Secret Widget', 'https://supersecret.example/abc'), { purchase_price: 40 }, { keep_watching: false });

    const res = await signedIn();
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('Secret Widget');
    expect(body).not.toContain('supersecret');
    // Top-level keys allow-list — must be exactly these six.
    const keys = Object.keys(res.body).sort();
    expect(keys).toEqual(['monthly', 'monthly_by_currency', 'purchase_count', 'since', 'total_saved', 'totals']);
    // Per currency: a code and amounts only.
    expect(res.body.totals).toEqual([{ currency: 'USD', saved: 60 }]);
    expect(Object.keys(res.body.monthly_by_currency)).toEqual(['USD']);
  });

  it('returns zeros when no purchases exist', async () => {
    const res = await signedIn();
    expect(res.status).toBe(200);
    expect(res.body.total_saved).toBe(0);
    expect(res.body.purchase_count).toBe(0);
    expect(res.body.since).toBeNull();
    expect(res.body.monthly).toEqual([]);
  });
});
