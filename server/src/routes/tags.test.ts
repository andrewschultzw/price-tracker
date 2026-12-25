import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import {
  addNotification, addPriceRecord, createTracker, generateOrGetWishlistShareToken, getSlugForTracker, getTrackerUrlsForTracker, setSetting,
  setTrackerWishlistFlag, updateTrackerUrl,
} from '../db/queries.js';
import { getUserById } from '../db/user-queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { sessionTokenForUser } from '../auth/sessions.test-support.js';
import { createApp } from '../app.js';

// Tags, through the real app. Made-up users and items.
let app: ReturnType<typeof createApp>;
let dana: string;
let sam: string;
let share: string;
let kettle: number;
let lamp: number;
let samsKettle: number;

function user(email: string, role = 'user'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Made Up', ?, 1)`,
  ).run(email, role).lastInsertRowid);
}
function item(name: string, userId: number): number {
  const t = createTracker({ name, url: `https://shop.example/${name.toLowerCase()}`, user_id: userId, threshold_price: 50 });
  const [store] = getTrackerUrlsForTracker(t.id);
  addPriceRecord(t.id, 40, 'USD', store.id, 'json-ld', name);
  updateTrackerUrl(store.id, { last_price: 40, availability: 'in_stock' });
  return t.id;
}
beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  const danaId = user('dana@household.example');
  const samId = user('sam@household.example', 'admin');
  kettle = item('Kettle', danaId);
  lamp = item('Lamp', danaId);
  samsKettle = item('Kettle', samId);
  setTrackerWishlistFlag(kettle, danaId, true);
  setSetting('share_in_deal_feed', 'true', danaId);
  share = generateOrGetWishlistShareToken(danaId);
  dana = `access_token=${sessionTokenForUser(getUserById(danaId)!)}`;
  sam = `access_token=${sessionTokenForUser(getUserById(samId)!)}`;
  app = createApp();
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

const add = (id: number, tag: unknown, as = dana) => request(app).post(`/api/trackers/${id}/tags`).set('Cookie', as).send({ tag });
const remove = (id: number, tag: string, as = dana) => request(app).delete(`/api/trackers/${id}/tags`).set('Cookie', as).send({ tag });
const tags = async (id: number, as = dana) => (await request(app).get(`/api/trackers/${id}`).set('Cookie', as)).body.tags;

describe('adding and removing', () => {
  it('answers with the tags in order, and the item and the list have them', async () => {
    await add(kettle, 'Kitchen');
    expect((await add(kettle, ' gift  ideas ')).body).toEqual({ tags: ['gift ideas', 'Kitchen'] });
    expect(await tags(kettle)).toEqual(['gift ideas', 'Kitchen']);
    const list = (await request(app).get('/api/trackers').set('Cookie', dana)).body;
    expect(Object.fromEntries(list.map((t: { id: number; tags: string[] }) => [t.id, t.tags]))).toEqual({ [kettle]: ['gift ideas', 'Kitchen'], [lamp]: [] });
    expect((await remove(kettle, 'KITCHEN')).body).toEqual({ tags: ['gift ideas'] });
    expect((await remove(kettle, 'never there')).body).toEqual({ tags: ['gift ideas'] });
  });

  it('"Garden" and "garden" are one tag, spelled as first typed; another user\'s spelling is their own', async () => {
    await add(kettle, 'Garden');
    expect((await add(kettle, 'garden')).body.tags).toEqual(['Garden']);
    expect((await add(lamp, 'GARDEN')).body.tags).toEqual(['Garden']);
    expect((await add(samsKettle, 'gARDEN', sam)).body.tags).toEqual(['gARDEN']);
  });

  it('two that look the same are one: hidden characters, or an accent written another way', async () => {
    await add(kettle, 'Caf\u00E9');
    expect((await add(kettle, 'Cafe\u0301')).body.tags).toEqual(['Caf\u00E9']);
    expect((await add(kettle, 'Ca\u200Bf\u00E9')).body.tags).toEqual(['Caf\u00E9']);
    expect((await add(kettle, '\u200B Caf\u00E9')).body.tags).toEqual(['Caf\u00E9']);
    await add(lamp, 'a b');
    expect((await add(lamp, 'a \u200B b')).body.tags).toEqual(['a b']);
  });

  it('are in the order of the alphabet, accents included', async () => {
    for (const tag of ['Zoo', '\u00C4nderung', 'boat']) await add(kettle, tag);
    expect(await tags(kettle)).toEqual(['\u00C4nderung', 'boat', 'Zoo']);
  });

  it('taken off one item, it stays on the others', async () => {
    await add(kettle, 'Garden');
    await add(lamp, 'Garden');
    await remove(kettle, 'Garden');
    expect([await tags(kettle), await tags(lamp)]).toEqual([[], ['Garden']]);
  });

  it('any tag that can be added can be removed', async () => {
    for (const [tag, kept = tag] of [['a/b'], ['50% off?'], ['#1 & more'], ['..'], ['Küche 🫖'],
      ['a \u200F b', 'a b'], ['a\n\u0007\tb', 'a b'], ['half \uD83C', 'half']]) {
      expect((await add(kettle, tag)).body.tags).toEqual([kept]);
      expect((await add(kettle, tag)).body.tags).toEqual([kept]);
      expect((await remove(kettle, kept)).body.tags).toEqual([]);
    }
  });

  it('30 characters and 10 tags at most; one already there still counts as done', async () => {
    expect((await add(lamp, 'x'.repeat(30))).status).toBe(200);
    // An emoji counts as two, as in the page's own field.
    expect((await add(lamp, 'x'.repeat(29) + '🫖')).status).toBe(400);
    const long = await add(lamp, 'x'.repeat(31));
    expect([long.status, long.body.error]).toEqual([400, 'A tag can be at most 30 characters.']);
    for (let i = 0; i < 10; i++) expect((await add(kettle, `tag ${i}`)).status).toBe(200);
    const more = await add(kettle, 'one more');
    expect([more.status, more.body.error]).toEqual([400, 'An item can have at most 10 tags.']);
    expect((await add(kettle, 'TAG 3')).status).toBe(200);
    expect(await tags(kettle)).toHaveLength(10);
  });

  it.each(['', '   ', '\u200B', null, 5, ['a'], undefined])('refuses %j', async tag => {
    expect((await add(kettle, tag)).status).toBe(400);
    expect(await tags(kettle)).toEqual([]);
  });

  it("another user's item: not found, and nothing changes", async () => {
    await add(kettle, 'Garden');
    expect((await add(kettle, 'mine', sam)).status).toBe(404);
    expect((await remove(kettle, 'Garden', sam)).status).toBe(404);
    expect(await tags(kettle)).toEqual(['Garden']);
    expect((await request(app).post(`/api/trackers/${kettle}/tags`).send({ tag: 'x' })).status).toBe(401);
  });
});

describe('private', () => {
  it("no public page, guest, other user, admin answer or export ever has one", async () => {
    await add(kettle, 'zebra-secret');
    // An alert that makes it a public deal, and one for the other user.
    getDb().prepare("UPDATE public_product_slugs SET product_title = 'Kettle'").run();
    const [store] = getTrackerUrlsForTracker(kettle);
    addNotification(kettle, 40, 50, 'email', store.id);
    addNotification(samsKettle, 40, 50, 'email', getTrackerUrlsForTracker(samsKettle)[0].id);
    const slug = getSlugForTracker(kettle);
    const item = `/api/trackers/${kettle}`;
    const read: [string, string][] = [
      [`/api/public/wishlist/${share}`, ''], ['/api/public/deals', ''], ['/sitemap.xml', ''],
      [`/api/public/products/${slug}`, ''], [`/p/${slug}`, ''],
      ...['/api/trackers', '/api/trackers/overlap-counts', '/api/trackers/search?q=kettle', `/api/trackers/${samsKettle}`,
        `/api/trackers/${samsKettle}/overlap`, '/api/admin/users', '/api/admin/audit', '/api/notifications', '/api/projects', item, `${item}/export?format=json`,
      ].map(p => [p, sam] as [string, string]),
      [`${item}/export?format=csv`, dana], [`${item}/export?format=json`, dana], ['/api/wishlist/me', dana],
      [`/api/public/wishlist/${share}`, dana],
    ];
    for (const [path, cookie] of read) {
      const res = await request(app).get(path).set('Cookie', cookie);
      expect(`${path} ${res.text}`).not.toContain('zebra-secret');
    }
    // The readers above did reach the item: the owner's own answer has it.
    expect((await request(app).get(item).set('Cookie', dana)).text).toContain('zebra-secret');
    expect((await request(app).get(`/api/public/wishlist/${share}`)).body.items).toHaveLength(1);
    expect((await request(app).get('/api/public/deals')).body.entries).toHaveLength(1);
    expect((await request(app).get('/sitemap.xml')).text).toContain(slug);
    expect((await request(app).get('/api/notifications').set('Cookie', sam)).text).toContain('Kettle');
    expect((await request(app).get(`/api/public/products/${slug}`)).status).toBe(200);
    expect((await request(app).get(`${item}/export?format=json`).set('Cookie', dana)).status).toBe(200);
  });
});
