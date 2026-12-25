import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { runMigrations } from '../db/migrations.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { approveIntent, createIntent, getIntentByToken, recordPurchase } from '../db/purchase-intents.js';
import { buyRouter } from './buy.js';
import { trackerPurchasesRouter, purchasesRouter } from './purchases.js';

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'A', 'user', 1)`,
  ).run(email).lastInsertRowid);
}

function seedTracker(userId: number, opts: { name?: string; url?: string; last_price?: number | null } = {}): number {
  const name = opts.name ?? 'T';
  const url = opts.url ?? 'https://amazon.com/dp/X';
  const lastPrice = opts.last_price ?? null;
  return Number(getDb().prepare(
    `INSERT INTO trackers (name, url, user_id, status, check_interval_minutes, jitter_minutes, last_price)
     VALUES (?, ?, ?, 'active', 60, 0, ?)`,
  ).run(name, url, userId, lastPrice).lastInsertRowid);
}

function seedPriceHistory(trackerId: number, entries: Array<{ price: number; at: string }>): void {
  const stmt = getDb().prepare(
    `INSERT INTO price_history (tracker_id, price, scraped_at) VALUES (?, ?, ?)`,
  );
  for (const e of entries) stmt.run(trackerId, e.price, e.at);
}

function authCookie(userId: number, role: 'user' | 'admin' = 'user'): string {
  const token = sessionToken({ userId, email: 'x@x.com', role });
  return `access_token=${token}`;
}

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/trackers', authMiddleware, trackerPurchasesRouter);
  app.use('/api/purchases', authMiddleware, purchasesRouter);
  app.use('/api/buy', authMiddleware, buyRouter);
  return app;
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  runMigrations();
});

describe('POST /api/trackers/:id/purchases', () => {
  it('creates a purchase, snapshots first_price, sets status=purchased', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    seedPriceHistory(trackerId, [
      { price: 100, at: '2026-01-01T00:00:00Z' },
      { price: 80, at: '2026-02-01T00:00:00Z' },
    ]);

    const res = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40, quantity: 2 });

    expect(res.status).toBe(201);
    expect(res.body.purchase.first_price).toBe(100);
    expect(res.body.purchase.purchase_price).toBe(40);
    expect(res.body.purchase.quantity).toBe(2);
    expect(res.body.tracker.status).toBe('purchased');
  });

  it('keep_watching=true leaves tracker active', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    const res = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40, keep_watching: true });
    expect(res.status).toBe(201);
    expect(res.body.tracker.status).toBe('active');
  });

  describe('with a buying link open', () => {
    const open = (trackerId: number) => createIntent({
      tracker_id: trackerId, tracker_url_id: null, asin: 'B0MADEUP01', price_at_arm: 40, threshold_at_arm: 45, quantity: 1, expires_at: '2999-01-01 00:00:00',
    });
    const count = () => getDb().prepare('SELECT COUNT(*) FROM purchases').pluck().get();
    const armed = (id: number) => getDb().prepare('SELECT buy_armed FROM trackers WHERE id = ?').pluck().get(id);

    it.each([['not used yet', false, false], ['opened at the store', true, false], ['opened, and the item stays watched', true, true]])(
      'closes the link (%s): it records no second purchase', async (_how, approved, keep_watching) => {
        const userId = seedUser('a@b.com');
        const [mine, other] = [seedTracker(userId, { last_price: 50 }), seedTracker(userId, { last_price: 50 })];
        getDb().prepare('UPDATE trackers SET buy_armed = 1').run();
        const [link, others] = [open(mine), open(other)];
        if (approved) approveIntent(link.id);
        const app = makeApp();
        const post = (path: string, body: object) => request(app).post(path).set('Cookie', authCookie(userId)).send(body);

        const bought = await post(`/api/trackers/${mine}/purchases`, { purchase_price: 40, keep_watching });
        expect(bought.status).toBe(201);
        expect(bought.body.tracker.status).toBe(keep_watching ? 'active' : 'purchased');
        expect((await post(`/api/buy/${link.token}/approve`, {})).status).toBe(409);
        expect((await post(`/api/buy/${link.token}/resolve`, { outcome: 'purchased' })).status).toBe(409);
        expect(count()).toBe(1);
        expect(getIntentByToken(link.token)).toMatchObject({ status: 'purchased', purchase_id: bought.body.purchase.id });
        // No new link at the next low price either; another item's stays as it is.
        expect([armed(mine), armed(other), getIntentByToken(others.token)!.status]).toEqual([0, 1, 'armed']);
      });

    it('changes no link that was closed before', async () => {
      const userId = seedUser('a@b.com');
      const id = seedTracker(userId, { last_price: 50 });
      const old = ['expired', 'canceled', 'not_completed', 'purchased'].map(status => {
        const link = open(id);
        getDb().prepare("UPDATE purchase_intents SET status = ?, resolved_at = '2026-01-01 00:00:00' WHERE id = ?").run(status, link.id);
        return link.token;
      });
      const link = open(id);
      const before = old.map(getIntentByToken);
      await request(makeApp()).post(`/api/trackers/${id}/purchases`).set('Cookie', authCookie(userId)).send({}).expect(201);
      expect(old.map(getIntentByToken)).toEqual(before);
      expect(getIntentByToken(link.token)!.resolved_at).not.toBeNull();
    });

    it('records nothing when the link could not be closed', () => {
      const id = seedTracker(seedUser('a@b.com'), { last_price: 50 });
      open(id);
      getDb().exec("CREATE TRIGGER stuck BEFORE UPDATE ON purchase_intents BEGIN SELECT RAISE(ABORT, 'made up'); END");
      expect(() => recordPurchase(id, { purchase_price: 40 }, { keep_watching: false })).toThrow('made up');
      expect(count()).toBe(0);
    });

    it('leaves the link open when the purchase is refused', async () => {
      const userId = seedUser('a@b.com');
      const id = seedTracker(userId);
      const link = open(id);
      expect((await request(makeApp()).post(`/api/trackers/${id}/purchases`).set('Cookie', authCookie(userId)).send({})).status).toBe(400);
      expect(getIntentByToken(link.token)!.status).toBe('armed');
    });

    it('without one, buying help stays as it was', async () => {
      const userId = seedUser('a@b.com');
      const id = seedTracker(userId, { last_price: 50 });
      getDb().prepare('UPDATE trackers SET buy_armed = 1').run();
      await request(makeApp()).post(`/api/trackers/${id}/purchases`).set('Cookie', authCookie(userId)).send({ keep_watching: true });
      expect(armed(id)).toBe(1);
    });
  });

  it('defaults purchase_price to tracker.last_price', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 73 });
    const res = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({});
    expect(res.status).toBe(201);
    expect(res.body.purchase.purchase_price).toBe(73);
  });

  it('rejects 404 when tracker does not belong to the user', async () => {
    const ownerId = seedUser('owner@b.com');
    const intruderId = seedUser('evil@b.com');
    const trackerId = seedTracker(ownerId);
    const res = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(intruderId))
      .send({ purchase_price: 10 });
    expect(res.status).toBe(404);
  });

  it('rejects 400 for negative purchase_price', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId);
    const res = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: -5 });
    expect(res.status).toBe(400);
  });

  it('rejects 400 when no purchase_price and tracker has no last_price', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: null });
    const res = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({});
    expect(res.status).toBe(400);
  });

  it('requires auth', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    const res = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .send({ purchase_price: 40 });
    expect(res.status).toBe(401);
  });
});

describe('GET /api/purchases', () => {
  it('returns purchases for the authed user, newest first', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 45, purchased_at: '2026-01-01T00:00:00Z' });
    await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40, purchased_at: '2026-02-01T00:00:00Z' });

    const res = await request(makeApp())
      .get('/api/purchases')
      .set('Cookie', authCookie(userId));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.purchases).toHaveLength(2);
    expect(res.body.purchases[0].purchase_price).toBe(40);
    expect(res.body.purchases[1].purchase_price).toBe(45);
  });

  it("does not return another user's purchases", async () => {
    const aId = seedUser('a@b.com');
    const bId = seedUser('b@b.com');
    const trackerA = seedTracker(aId, { last_price: 50 });
    await request(makeApp())
      .post(`/api/trackers/${trackerA}/purchases`)
      .set('Cookie', authCookie(aId))
      .send({ purchase_price: 40 });
    const res = await request(makeApp())
      .get('/api/purchases')
      .set('Cookie', authCookie(bId));
    expect(res.status).toBe(200);
    expect(res.body.purchases).toHaveLength(0);
    expect(res.body.total).toBe(0);
  });

  it('honors limit and offset query params', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    for (let i = 0; i < 3; i++) {
      await request(makeApp())
        .post(`/api/trackers/${trackerId}/purchases`)
        .set('Cookie', authCookie(userId))
        .send({ purchase_price: 10 + i, purchased_at: `2026-0${i + 1}-01T00:00:00Z` });
    }
    const res = await request(makeApp())
      .get('/api/purchases?limit=1&offset=1')
      .set('Cookie', authCookie(userId));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.purchases).toHaveLength(1);
  });

  it('requires auth', async () => {
    const res = await request(makeApp()).get('/api/purchases');
    expect(res.status).toBe(401);
  });
});

describe('PATCH /api/purchases/:id', () => {
  it('updates price and quantity', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    const created = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40 });
    const id = created.body.purchase.id;

    const res = await request(makeApp())
      .patch(`/api/purchases/${id}`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 35, quantity: 2 });
    expect(res.status).toBe(200);
    expect(res.body.purchase.purchase_price).toBe(35);
    expect(res.body.purchase.quantity).toBe(2);
  });

  it('rejects 404 when the purchase belongs to another user', async () => {
    const aId = seedUser('a@b.com');
    const bId = seedUser('b@b.com');
    const trackerA = seedTracker(aId, { last_price: 50 });
    const created = await request(makeApp())
      .post(`/api/trackers/${trackerA}/purchases`)
      .set('Cookie', authCookie(aId))
      .send({ purchase_price: 40 });
    const res = await request(makeApp())
      .patch(`/api/purchases/${created.body.purchase.id}`)
      .set('Cookie', authCookie(bId))
      .send({ purchase_price: 1 });
    expect(res.status).toBe(404);
  });

  it('rejects 404 for an unknown purchase id', async () => {
    const userId = seedUser('a@b.com');
    const res = await request(makeApp())
      .patch(`/api/purchases/99999`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 1 });
    expect(res.status).toBe(404);
  });

  it('rejects 400 for invalid body (negative price)', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    const created = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40 });
    const res = await request(makeApp())
      .patch(`/api/purchases/${created.body.purchase.id}`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: -1 });
    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/purchases/:id', () => {
  it('removes the purchase and re-activates the tracker if it was the only one', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    const created = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40 });
    expect(created.body.tracker.status).toBe('purchased');

    const del = await request(makeApp())
      .delete(`/api/purchases/${created.body.purchase.id}`)
      .set('Cookie', authCookie(userId));
    expect(del.status).toBe(200);
    expect(del.body.ok).toBe(true);
    expect(del.body.tracker.status).toBe('active');
  });

  it('both answers carry the item as its page shows it: its picture and what is wrong with it', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    const storeId = getDb().prepare(
      "INSERT INTO tracker_urls (tracker_id, url, position, status) VALUES (?, 'https://shop.example/x', 0, 'active')",
    ).run(trackerId).lastInsertRowid;
    const picture = 'a'.repeat(32);
    getDb().prepare("INSERT INTO tracker_pictures (store_id, tracker_id, file_id, next_try_at) VALUES (?, ?, ?, '2026-01-01')")
      .run(storeId, trackerId, picture);
    const created = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40 });
    const del = await request(makeApp())
      .delete(`/api/purchases/${created.body.purchase.id}`)
      .set('Cookie', authCookie(userId));
    for (const { body } of [created, del]) {
      expect(body.tracker.picture_id).toBe(picture);
      expect(body.tracker).toHaveProperty('problem');
    }
  });

  it('keeps tracker purchased if other purchases remain', async () => {
    const userId = seedUser('a@b.com');
    const trackerId = seedTracker(userId, { last_price: 50 });
    await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 45 });
    const second = await request(makeApp())
      .post(`/api/trackers/${trackerId}/purchases`)
      .set('Cookie', authCookie(userId))
      .send({ purchase_price: 40 });
    const del = await request(makeApp())
      .delete(`/api/purchases/${second.body.purchase.id}`)
      .set('Cookie', authCookie(userId));
    expect(del.status).toBe(200);
    expect(del.body.tracker.status).toBe('purchased');
  });

  it("rejects 404 when the purchase belongs to another user", async () => {
    const aId = seedUser('a@b.com');
    const bId = seedUser('b@b.com');
    const trackerA = seedTracker(aId, { last_price: 50 });
    const created = await request(makeApp())
      .post(`/api/trackers/${trackerA}/purchases`)
      .set('Cookie', authCookie(aId))
      .send({ purchase_price: 40 });
    const res = await request(makeApp())
      .delete(`/api/purchases/${created.body.purchase.id}`)
      .set('Cookie', authCookie(bId));
    expect(res.status).toBe(404);
  });

  it('rejects 404 for an unknown purchase id', async () => {
    const userId = seedUser('a@b.com');
    const res = await request(makeApp())
      .delete(`/api/purchases/99999`)
      .set('Cookie', authCookie(userId));
    expect(res.status).toBe(404);
  });
});

// A purchase may name the seller it was bought from (tracker_url_id). Only
// a seller of the purchase's own tracker counts: the purchase list shows
// that seller's URL, so another user's seller id would show their URL.
describe("a purchase's seller: only one of its own tracker's sellers", () => {
  function seedSeller(trackerId: number, url: string, position: number): number {
    return Number(getDb().prepare(
      'INSERT INTO tracker_urls (tracker_id, url, position) VALUES (?, ?, ?)',
    ).run(trackerId, url, position).lastInsertRowid);
  }
  const A_SELLER_URL = 'https://store-a.example/p/made-up-private-item';

  function seedTwoUsers() {
    const a = seedUser('a@example.test');
    const b = seedUser('b@example.test');
    const tA = seedTracker(a, { last_price: 50 });
    const aSeller = seedSeller(tA, A_SELLER_URL, 0);
    const tB = seedTracker(b, { last_price: 50 });
    const bSeller = seedSeller(tB, 'https://store-b.example/p/made-up-item', 0);
    return { a, b, tA, aSeller, tB, bSeller };
  }
  const purchaseCount = (): number =>
    (getDb().prepare('SELECT COUNT(*) AS c FROM purchases').get() as { c: number }).c;

  it("POST: B can't log a purchase naming A's seller, and nothing is saved", async () => {
    const { b, aSeller, tB } = seedTwoUsers();

    const res = await request(makeApp())
      .post(`/api/trackers/${tB}/purchases`)
      .set('Cookie', authCookie(b))
      .send({ purchase_price: 40, tracker_url_id: aSeller });

    expect(res.status).toBe(404);
    expect(purchaseCount()).toBe(0);
    expect(getDb().prepare('SELECT status FROM trackers WHERE id = ?').get(tB)).toEqual({ status: 'active' });
    const list = await request(makeApp()).get('/api/purchases').set('Cookie', authCookie(b));
    expect(JSON.stringify(list.body)).not.toContain('store-a.example');
  });

  it("PATCH: B can't point their purchase at A's seller", async () => {
    const { b, aSeller, tB, bSeller } = seedTwoUsers();
    const created = await request(makeApp())
      .post(`/api/trackers/${tB}/purchases`)
      .set('Cookie', authCookie(b))
      .send({ purchase_price: 40, tracker_url_id: bSeller });
    expect(created.status).toBe(201);

    const res = await request(makeApp())
      .patch(`/api/purchases/${created.body.purchase.id}`)
      .set('Cookie', authCookie(b))
      .send({ tracker_url_id: aSeller });

    expect(res.status).toBe(404);
    expect(getDb().prepare('SELECT tracker_url_id FROM purchases WHERE id = ?').get(created.body.purchase.id))
      .toEqual({ tracker_url_id: bSeller });
    const list = await request(makeApp()).get('/api/purchases').set('Cookie', authCookie(b));
    expect(JSON.stringify(list.body)).not.toContain('store-a.example');
  });

  it("the owner's own seller, or none, is still accepted, and the list shows the owner's seller", async () => {
    const { b, tB, bSeller } = seedTwoUsers();
    const named = await request(makeApp())
      .post(`/api/trackers/${tB}/purchases`)
      .set('Cookie', authCookie(b))
      .send({ purchase_price: 40, tracker_url_id: bSeller, keep_watching: true });
    expect(named.status).toBe(201);
    const unnamed = await request(makeApp())
      .post(`/api/trackers/${tB}/purchases`)
      .set('Cookie', authCookie(b))
      .send({ purchase_price: 41, tracker_url_id: null });
    expect(unnamed.status).toBe(201);
    const cleared = await request(makeApp())
      .patch(`/api/purchases/${named.body.purchase.id}`)
      .set('Cookie', authCookie(b))
      .send({ tracker_url_id: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.purchase.tracker_url_id).toBeNull();
    const renamed = await request(makeApp())
      .patch(`/api/purchases/${named.body.purchase.id}`)
      .set('Cookie', authCookie(b))
      .send({ tracker_url_id: bSeller });
    expect(renamed.status).toBe(200);

    const list = await request(makeApp()).get('/api/purchases').set('Cookie', authCookie(b));
    const labels = list.body.purchases.map((p: { seller_label: string | null }) => p.seller_label);
    expect(labels).toContain('https://store-b.example/p/made-up-item');
    expect(labels).toContain(null);
  });

  it("a purchase already saved with another tracker's seller lists no seller URL", async () => {
    const { b, aSeller, tB } = seedTwoUsers();
    getDb().prepare(
      `INSERT INTO purchases (tracker_id, tracker_url_id, purchase_price, quantity, first_price, purchased_at)
       VALUES (?, ?, 40, 1, 50, '2026-01-01T00:00:00Z')`,
    ).run(tB, aSeller);

    const list = await request(makeApp()).get('/api/purchases').set('Cookie', authCookie(b));

    expect(list.body.purchases).toHaveLength(1);
    expect(list.body.purchases[0].seller_label).toBeNull();
    expect(JSON.stringify(list.body)).not.toContain('store-a.example');
  });
});
