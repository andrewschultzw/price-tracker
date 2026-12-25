import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createTracker, generateOrGetWishlistShareToken, setSetting, setTrackerWishlistFlag } from '../db/queries.js';
import { getUserById } from '../db/user-queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { sessionTokenForUser } from '../auth/sessions.test-support.js';
import { config } from '../config.js';
import { createApp } from '../app.js';
import { logger } from '../logger.js';

// The owner of a wishlist never learns what was claimed: through the real
// app, every answer a signed-in owner gets is the same before and after a
// claim. Made-up users and items.

let app: ReturnType<typeof createApp>;
let ownerId: number;
let ownerCookie: string;
let guestCookie: string;
let share: string;
let kettle: number;
let lamp: number;

function seedUser(email: string, role: 'admin' | 'user'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', ?, 1)`,
  ).run(email, role).lastInsertRowid);
}
const cookieFor = (id: number) => `access_token=${sessionTokenForUser(getUserById(id)!)}`;
const list = () => `/api/public/wishlist/${share}`;
const claimPath = (id: number | string) => `${list()}/claim/${id}`;

/** A guest claims an item; the claim's token. */
async function guestClaims(id: number): Promise<string> {
  const res = await request(app).post(claimPath(id)).send({});
  expect(res.status).toBe(201);
  return res.body.claim_token;
}

/** All of an answer the owner could tell two apart by. Not Node's own Date header: it follows the real clock. */
const seen = (res: request.Response) => {
  const { date: _date, ...headers } = res.headers;
  return { status: res.status, headers, text: res.text };
};

beforeEach(() => {
  // One moment for every answer, so that only a claim could change one.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T12:00:00Z') });
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  // An admin, so that the admin answers are compared too.
  ownerId = seedUser('pat@example.test', 'admin');
  kettle = createTracker({ name: 'Made-up Kettle', url: 'https://shop.example/kettle', user_id: ownerId }).id;
  lamp = createTracker({ name: 'Made-up Lamp', url: 'https://shop.example/lamp', user_id: ownerId }).id;
  for (const id of [kettle, lamp]) setTrackerWishlistFlag(id, ownerId, true);
  getDb().prepare("UPDATE tracker_urls SET availability = 'out_of_stock', last_checked_at = '2026-06-01 11:00:00' WHERE tracker_id = ?").run(kettle);
  setSetting('wishlist_name', 'Pat and family', ownerId);
  share = generateOrGetWishlistShareToken(ownerId);
  ownerCookie = cookieFor(ownerId);
  guestCookie = cookieFor(seedUser('sam@example.test', 'user'));
  app = createApp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a claim, seen by the owner', () => {
  it('changes no answer they can read', async () => {
    const item = `/api/trackers/${kettle}`;
    const paths = [
      list(), '/api/wishlist/me',
      '/api/trackers', '/api/trackers/sparklines', '/api/trackers/stats', '/api/trackers/overlap-counts',
      '/api/trackers/search?q=kettle', '/api/trackers/match?url=https%3A%2F%2Fshop.example%2Fkettle',
      item, `${item}/stats`, `${item}/public-slug`, `${item}/overlap`, `${item}/urls`, `${item}/prices`,
      `${item}/export?format=csv`, `${item}/export?format=json`,
      '/api/purchases', '/api/projects', '/api/settings', '/api/notifications', '/api/notifications/unread-count',
      '/api/auth/me', '/api/health', '/api/releases/latest', '/api/invites', '/api/feedback',
      '/api/public/deals', '/api/savings', '/sitemap.xml',
      '/api/admin/users', '/api/admin/audit', '/api/admin/invites', '/api/admin/feedback',
    ];
    const errors = [`${list()}x`, '/api/trackers/999999'];
    const readAll = async () => {
      const answers: Record<string, ReturnType<typeof seen>> = {};
      for (const path of [...paths, ...errors]) answers[path] = seen(await request(app).get(path).set('Cookie', ownerCookie));
      return answers;
    };
    await readAll(); // the first visit may leave something behind (last seen)
    const before = await readAll();
    // Real answers, not the same refusal twice.
    expect(paths.filter(p => before[p].status !== 200)).toEqual([]);
    expect(errors.map(p => before[p].status)).toEqual([404, 404]);
    // What the wishlist page shows is in there, for the claimed item too.
    const mine = JSON.parse(before['/api/wishlist/me'].text);
    expect(mine.guest_name).toBe('Pat and family');
    expect(mine.items.map((i: { id: number; out_of_stock: boolean }) => [i.id, i.out_of_stock]).sort()).toEqual([[kettle, true], [lamp, false]]);
    await guestClaims(kettle);
    expect(await readAll()).toEqual(before);
  });

  it('saving the name and asking for the link answer the same after a claim', async () => {
    const both = async () => [
      seen(await request(app).put('/api/settings').set('Cookie', ownerCookie).send({ wishlist_name: 'Pat' })),
      seen(await request(app).post('/api/wishlist/share-token').set('Cookie', ownerCookie).send({})),
    ];
    const before = await both();
    expect(before.map(a => a.status)).toEqual([200, 200]);
    await guestClaims(kettle);
    expect(await both()).toEqual(before);
  });

  it('their own link: every item in order, no word about claims, never stored', async () => {
    await guestClaims(kettle);
    const res = await request(app).get(list()).set('Cookie', ownerCookie);
    expect(res.status).toBe(200);
    expect(res.body.own_list).toBe(true);
    expect(res.body.items.map((i: { name: string }) => i.name)).toEqual(['Made-up Kettle', 'Made-up Lamp']);
    expect(res.text).not.toMatch(/claim/i);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('claiming and undoing get one refusal, whatever the item, and change nothing', async () => {
    const token = await guestClaims(kettle);
    const answers = [];
    for (const id of [kettle, lamp, 999999, 'not-a-number']) {
      answers.push(seen(await request(app).post(claimPath(id)).set('Cookie', ownerCookie).send({})));
    }
    for (const id of [kettle, lamp, 999999, 'not-a-number']) {
      for (const body of [{ claim_token: token }, { claim_token: 'wc_wrong' }, {}]) {
        answers.push(seen(await request(app).delete(claimPath(id)).set('Cookie', ownerCookie).send(body)));
      }
    }
    expect(answers[0].status).toBe(403);
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect(getDb().prepare('SELECT tracker_id FROM wishlist_claims').all()).toEqual([{ tracker_id: kettle }]);
  });

  it('taking an item off the list or deleting it answers the same, claimed or not', async () => {
    await guestClaims(kettle);
    const off = async (id: number) => seen(await request(app).patch(`/api/wishlist/items/${id}`).set('Cookie', ownerCookie).send({ is_wishlisted: false }));
    expect(await off(kettle)).toEqual(await off(lamp));
    const gone = async (id: number) => seen(await request(app).delete(`/api/trackers/${id}`).set('Cookie', ownerCookie));
    expect(await gone(kettle)).toEqual(await gone(lamp));
  });

  it('a user who must change their password is still the owner', async () => {
    await guestClaims(kettle);
    getDb().prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(ownerId);
    const res = await request(app).get(list()).set('Cookie', ownerCookie);
    expect(res.body.own_list).toBe(true);
    expect(res.text).not.toMatch(/claim/i);
  });

  it("the log says neither which item was claimed nor which claim was undone", async () => {
    const info = vi.spyOn(logger, 'info');
    const token = await guestClaims(kettle);
    expect((await request(app).delete(claimPath(kettle)).send({ claim_token: token })).status).toBe(204);
    const lines = info.mock.calls.filter(c => /claim/.test(JSON.stringify(c)));
    expect(lines).toEqual([
      [{ owner_id: ownerId }, 'wishlist_item_claimed'],
      [{ owner_id: ownerId }, 'wishlist_claim_released'],
    ]);
  });
});

describe('a sign-in that has run out', () => {
  const all = (set: (r: request.Test) => request.Test) => Promise.all([
    set(request(app).get(list())),
    set(request(app).post(claimPath(lamp))),
    set(request(app).post(claimPath(kettle))),
    set(request(app).delete(claimPath(kettle))),
  ]);

  it('is refused before anything is read or written, never answered as a guest', async () => {
    await guestClaims(kettle);
    vi.setSystemTime(Date.now() + (config.jwtAccessExpirySeconds + 1) * 1000);
    // The cookie still sent; and gone, with only the page's word for it.
    for (const res of [
      ...await all(r => r.set('Cookie', ownerCookie)),
      ...await all(r => r.set('X-Signed-In', '1')),
    ]) {
      expect(res.status).toBe(401);
      expect(res.text).not.toMatch(/claim/i);
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM wishlist_claims').get()).toEqual({ n: 1 });
  });

  it('the renewal says whether there was a sign-in at all', async () => {
    const none = await request(app).post('/api/auth/refresh');
    expect([none.status, none.body.code]).toEqual([401, 'no_refresh_token']);
    const ended = await request(app).post('/api/auth/refresh').set('Cookie', 'refresh_token=made-up');
    expect([ended.status, ended.body.code]).toEqual([401, undefined]);
  });
});

describe('everyone else', () => {
  it('signed out or signed in as someone else, still sees claims, and can claim and undo', async () => {
    await guestClaims(kettle);
    for (const cookie of ['', guestCookie]) {
      const as = (r: request.Test) => (cookie ? r.set('Cookie', cookie).set('X-Signed-In', '1') : r);
      const res = await as(request(app).get(list()));
      expect(res.body.own_list).toBeUndefined();
      expect(res.body.items.map((i: { is_claimed: boolean }) => i.is_claimed)).toEqual([true, false]);
      expect((await as(request(app).post(claimPath(kettle))).send({})).status).toBe(409);
      const mine = await as(request(app).post(claimPath(lamp))).send({});
      expect(mine.status).toBe(201);
      expect((await as(request(app).delete(claimPath(lamp))).send({ claim_token: mine.body.claim_token })).status).toBe(204);
    }
  });
});
