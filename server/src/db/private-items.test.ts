import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createApp } from '../app.js';
import { createAppKey } from '../app-keys/keys.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { checkTrackerUrl } from '../scheduler/cron.js';
import { _setDbForTesting, getDb } from './connection.js';
import { changeLink } from './link-change.js';
import { runMigrations } from './migrations.js';
import {
  addNotification, addTrackerUrl, createPurchase, createSlugForUrl, createTracker, deleteTracker, deleteTrackerUrl,
  getSlugForTracker, getTrackerById, getTrackerUrlsForTracker, getPublicWishlistByToken, generateOrGetWishlistShareToken,
  setSetting, updateTracker,
} from './queries.js';
import { initializeSchema } from './schema.js';

// Made-up users and stores only: this repo is public.
const MUG = 'https://shop.example/mug';
const LAMP = 'https://shop.example/lamp';
const DESK = 'https://other.example/desk';
const [ANN, BEN, CLEO] = [1, 2, 3];

function freshDb(): void {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  for (const name of ['Ann', 'Ben', 'Cleo']) {
    const id = Number(db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES (?, 'h', ?)").run(`${name}@household.example`, name).lastInsertRowid);
    // Everyone shares all they can.
    setSetting('share_display_name', 'true', id);
    setSetting('share_in_deal_feed', 'true', id);
  }
}

const primary = (id: number) => getTrackerUrlsForTracker(id)[0];
const read = (storeId: number, price: number, url: string, title: string) =>
  checkTrackerUrl(storeId, false, async () => ({ price, currency: 'USD', strategy: 'json-ld', finalUrl: url, readOnUrl: url, title }) as never);

/** Ann's item, added by another app or (the control) by hand. */
const annsItem = (url: string, key: number | null) =>
  createTracker({ name: "Ann's own name", url, threshold_price: 500, user_id: ANN, app_key_id: key });

/** An item that has been read, has alerted, and was bought. */
async function live(id: number, price: number, url: string, title: string): Promise<void> {
  await read(primary(id).id, price, url, title);
  addNotification(id, price, 500, 'ntfy', primary(id).id);
  createPurchase(id, { purchase_price: price - 1, quantity: 1, purchased_at: '2026-01-02' } as never, { keep_watching: true });
}

type Ann = 'none' | 'private' | 'ordinary';
async function world(ann: Ann, when: 'older' | 'younger', price: number): Promise<{ ben: number; cleo: number }> {
  freshDb();
  const key = createAppKey(ANN, 'Weekend helper');
  if (!key.ok) throw new Error('no key');
  const mark = ann === 'private' ? key.summary.id : null;
  const annsPart = async () => {
    if (ann === 'none') return;
    // The same product as Ben's and Cleo's, and one nobody else has.
    await live(annsItem(MUG, mark).id, price, MUG, 'Mug as Ann was shown it');
    await live(annsItem(LAMP, mark).id, 20, LAMP, 'Lamp');
  };
  if (when === 'older') await annsPart();
  const ben = createTracker({ name: "Ben's own name", url: MUG, threshold_price: 500, user_id: BEN });
  await live(ben.id, 45, MUG, 'Mug');
  const cleo = createTracker({ name: "Cleo's own name", url: MUG, threshold_price: 500, user_id: CLEO });
  await live(cleo.id, 50, MUG, 'Mug');
  if (when === 'younger') await annsPart();
  return { ben: ben.id, cleo: cleo.id };
}

let app: ReturnType<typeof createApp>;

/** Everything a visitor or another user can be told. */
async function told(w: { ben: number; cleo: number }): Promise<Record<string, unknown>> {
  const get = async (path: string, as?: number) => {
    const r = request(app).get(path);
    if (as) r.set('Cookie', `access_token=${sessionToken({ userId: as, email: 'x@household.example', role: 'user' })}`);
    const res = await r;
    return res.type === 'application/json' ? res.body : res.text;
  };
  const pages = getDb().prepare('SELECT slug, normalized_url, product_title FROM public_product_slugs ORDER BY slug').all() as Array<{ slug: string }>;
  const shown = [];
  for (const { slug } of pages) shown.push(await get(`/api/public/products/${slug}`));
  const others = [];
  for (const [id, user] of [[w.ben, BEN], [w.cleo, CLEO]]) {
    others.push(
      await get(`/api/trackers/${id}/overlap`, user),
      Object.values(await get('/api/trackers/overlap-counts', user)),
      await get('/api/savings', user),
    );
  }
  return {
    pages, shown, others,
    oldAddresses: getDb().prepare('SELECT COUNT(*) FROM public_product_slug_redirects').pluck().get(),
    sitemap: await get('/sitemap.xml'),
    deals: (await get('/api/public/deals')).entries,
  };
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(Buffer.alloc(32, 7).toString('base64'));
  app = createApp();
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('a private item', () => {
  it.each([
    ['older and cheaper', 'older', 9], ['older and dearer', 'older', 90],
    ['younger and cheaper', 'younger', 9], ['younger and dearer', 'younger', 90],
  ] as const)('%s than the others: everyone else is told what they would be without it', async (_, when, price) => {
    const without = await told(await world('none', when, price));
    // There is something to tell.
    expect(without.shown).toEqual([expect.objectContaining({ lowest_current_price: 45, lowest_ever_price: 45, sample_count: 2, display_name: 'Mug' })]);
    expect(without.deals).toEqual([expect.objectContaining({ current_price: expect.any(Number) })]);
    expect(without.others).toContainEqual({ count: 1, names: ['Cleo'], communityLow: 45 });
    expect(without.others).toContainEqual(expect.objectContaining({ purchase_count: 2, total_saved: 2 }));

    // The same item added by hand shows in every one of them.
    const byHand = await told(await world('ordinary', when, price));
    for (const place of ['pages', 'shown', 'others', 'sitemap', 'deals']) expect(byHand[place], place).not.toEqual(without[place]);

    expect(await told(await world('private', when, price))).toEqual(without);
  });

  it('starting again changes none of that', async () => {
    const w = await world('private', 'older', 9);
    const before = await told(w);
    runMigrations();
    expect(await told(w)).toEqual(before);
  });

  it("is its owner's as ever, and has no public page for them", async () => {
    await world('private', 'older', 9);
    const cookie = `access_token=${sessionToken({ userId: ANN, email: 'ann@household.example', role: 'user' })}`;
    const items = (await request(app).get('/api/trackers').set('Cookie', cookie)).body as Array<{ id: number; last_price: number }>;
    expect(items.map(i => i.last_price).sort()).toEqual([20, 9]);
    for (const i of items) expect(getSlugForTracker(i.id, getTrackerById(i.id)!.normalized_url)).toBeNull();
    // Others with the product are counted for them, not they for the others.
    const mug = items.find(i => i.last_price === 9)!;
    expect((await request(app).get(`/api/trackers/${mug.id}/overlap`).set('Cookie', cookie)).body).toEqual({ count: 2, names: ['Ben', 'Cleo'], communityLow: 45 });
  });

  it("a page whose only ordinary item is deleted isn't handed to it, nor shows its link or prices", async () => {
    const w = await world('private', 'older', 9);
    deleteTracker(w.ben, BEN);
    deleteTracker(w.cleo, CLEO);
    const page = getDb().prepare('SELECT slug, tracker_id FROM public_product_slugs').get() as { slug: string; tracker_id: number | null };
    expect(page.tracker_id).toBeNull();
    expect((await request(app).get(`/api/public/products/${page.slug}`)).body).toMatchObject({ product_url: null, lowest_current_price: null, lowest_ever_price: null, sample_count: 0, price_history: [] });
    expect((await request(app).get('/sitemap.xml')).text).not.toContain('/p/');
    // The next item added by hand gets the page back.
    const again = createTracker({ name: 'x', url: MUG, user_id: BEN });
    expect(getSlugForTracker(again.id, null)).toBe(page.slug);
  });

  it('an ordinary item that moves on hands its page to the next ordinary one, however old the private one is', async () => {
    const w = await world('private', 'older', 9);
    changeLink(w.ben, BEN, primary(w.ben).id, { url: DESK, condition: 'new', read: { price: 30, currency: 'USD', strategy: 'json-ld', finalUrl: DESK, title: 'Desk' } as never });
    expect(getDb().prepare("SELECT tracker_id FROM public_product_slugs WHERE product_title = 'Mug'").pluck().get()).toBe(w.cleo);
  });

  it('leaves nothing public behind when its store, its link or the item itself goes', async () => {
    const w = await world('none', 'older', 9);
    const without = await told(w);
    const key = createAppKey(ANN, 'Weekend helper');
    if (!key.ok) throw new Error('no key');
    const item = annsItem(LAMP, key.summary.id);
    const same = async (step: string) => expect(await told(w), step).toEqual(without);
    await live(item.id, 20, LAMP, 'Lamp');
    const second = addTrackerUrl(item.id, MUG);
    await read(second.id, 9, MUG, 'Mug as Ann was shown it');
    await same('two stores');
    deleteTrackerUrl(primary(item.id).id, item.id);
    expect(getDb().prepare('SELECT COUNT(*) FROM price_history WHERE tracker_id = ? AND tracker_url_id IS NULL').pluck().get(item.id)).toBeGreaterThan(0);
    await same('its first store removed, and the second now first');
    changeLink(item.id, ANN, primary(item.id).id, { url: DESK, condition: 'new', read: { price: 30, currency: 'USD', strategy: 'json-ld', finalUrl: DESK, title: 'Desk' } as never });
    await read(primary(item.id).id, 30, DESK, 'Desk');
    expect(getTrackerById(item.id)!.url).toBe(DESK);
    await same('its link changed');
    updateTracker(item.id, { name: 'Another name' });
    runMigrations();
    await same('started again');
    deleteTracker(item.id, ANN);
    for (const table of ['price_history', 'notifications', 'replaced_links', 'tracker_urls', 'purchases']) {
      expect(getDb().prepare(`SELECT COUNT(*) FROM ${table} WHERE tracker_id = ?`).pluck().get(item.id), table).toBe(0);
    }
    runMigrations();
    await same('deleted');
  });

  it.each([['nobody else has the product', false], ['another user has the product', true]] as const)(
    'a page given to it by an older build ends with no item, and shows nothing of its name, link or prices: %s', async (_, shared) => {
      freshDb();
      const key = createAppKey(ANN, 'Weekend helper');
      if (!key.ok) throw new Error('no key');
      const item = annsItem(MUG, key.summary.id);
      await live(item.id, 9, MUG, 'Mug as Ann was shown it');
      const ben = createTracker({ name: "Ben's own name", url: MUG, threshold_price: 500, user_id: BEN });
      await live(ben.id, 45, MUG, 'Mug');
      if (shared) await live(createTracker({ name: "Cleo's own name", url: MUG, threshold_price: 500, user_id: CLEO }).id, 50, MUG, 'Mug');
      deleteTracker(ben.id, BEN);
      const page = () => getDb().prepare('SELECT slug, tracker_id FROM public_product_slugs').get() as { slug: string; tracker_id: number | null };
      const { slug } = page();
      // What a build before v53 runs when it picks the product's oldest item.
      getDb().prepare('UPDATE public_product_slugs SET tracker_id = ? WHERE slug = ?').run(item.id, slug);
      expect(page().tracker_id).toBeNull();
      // It is read again, and the app starts again.
      await read(primary(item.id).id, 8, MUG, 'Mug as Ann was shown it');
      const check = async () => {
        const answer = await request(app).get(`/api/public/products/${slug}`);
        expect(answer.body).toMatchObject({ display_name: 'Mug', lowest_current_price: shared ? 50 : null, lowest_ever_price: shared ? 50 : null, sample_count: shared ? 1 : 0 });
        expect(answer.body.price_history.map((d: { price: number }) => d.price)).toEqual(shared ? [50] : []);
        expect(answer.text).not.toContain('Ann');
        if (!shared) expect(answer.body.product_url).toBeNull();
      };
      await check();
      runMigrations();
      await check();
    });

  it('is on the wishlist when its owner puts it there, with nothing of the key', async () => {
    freshDb();
    const key = createAppKey(ANN, 'Weekend helper');
    if (!key.ok) throw new Error('no key');
    const item = annsItem(LAMP, key.summary.id);
    await read(primary(item.id).id, 20, LAMP, 'Lamp');
    const token = generateOrGetWishlistShareToken(ANN);
    expect(getPublicWishlistByToken(token)!.items).toEqual([]);
    updateTracker(item.id, { is_wishlisted: 1 } as never);
    const answer = await request(app).get(`/api/public/wishlist/${token}`);
    expect(answer.body.items).toHaveLength(1);
    expect(answer.text).not.toContain('Weekend');
    expect(answer.text).not.toContain('app_key');
  });

  it("can't be made, or made ordinary, by any request a user sends today", async () => {
    freshDb();
    const key = createAppKey(ANN, 'Weekend helper');
    if (!key.ok) throw new Error('no key');
    const cookie = `access_token=${sessionToken({ userId: ANN, email: 'ann@household.example', role: 'user' })}`;
    const made = await request(app).post('/api/trackers').set('Cookie', cookie).send({ name: 'Mug', url: 'https://203.0.114.10/mug', app_key_id: key.summary.id });
    expect(made.status).toBe(201);
    expect(getTrackerById(made.body.id)!.app_key_id).toBeNull();
    const item = annsItem(LAMP, key.summary.id);
    expect((await request(app).put(`/api/trackers/${item.id}`).set('Cookie', cookie).send({ name: 'Lamp', app_key_id: null })).status).toBe(200);
    expect(getTrackerById(item.id)).toMatchObject({ name: 'Lamp', app_key_id: key.summary.id });
  });

  it('gets no page from the functions that make them', () => {
    freshDb();
    const key = createAppKey(ANN, 'Weekend helper');
    if (!key.ok) throw new Error('no key');
    const item = annsItem(LAMP, key.summary.id);
    expect(createSlugForUrl(item.normalized_url, item.id)).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) FROM public_product_slugs').pluck().get()).toBe(0);
  });
});
