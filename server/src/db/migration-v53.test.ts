import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createAppKey } from '../app-keys/keys.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { logger } from '../logger.js';
import { _setDbForTesting, getDb } from './connection.js';
import { runMigrations } from './migrations.js';
import { createTracker } from './queries.js';
import { initializeSchema } from './schema.js';

// Made-up data only.
const TRIGGERS = ['private_item_gets_no_page', 'private_item_makes_no_page'];
const LAMP = 'https://shop.example/lamp';
const MUG = 'https://shop.example/mug';

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  for (const name of ['Ann', 'Ben']) {
    db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES (?, 'h', ?)").run(`${name}@household.example`, name);
  }
});
afterEach(() => {
  vi.mocked(logger.warn).mockClear();
  _setDbForTesting(null);
  resetCrypto();
});

const pages = () => getDb().prepare('SELECT slug, normalized_url, tracker_id FROM public_product_slugs ORDER BY rowid').all() as Array<{ slug: string; normalized_url: string; tracker_id: number | null }>;
const marked = (url: string, user = 1) => {
  const key = createAppKey(user, 'Helper');
  if (!key.ok) throw new Error('no key');
  return createTracker({ name: 'x', url, user_id: user, app_key_id: key.summary.id });
};
const triggers = () => getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'private_item_%' ORDER BY name").pluck().all();
const count = (table: string) => getDb().prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
/** What the build before v53 runs to make a page. */
const makePage = (how: string, slug: string, url: string, item: number) =>
  getDb().prepare(`${how} INTO public_product_slugs (slug, normalized_url, display_name, created_at, tracker_id) VALUES (?, ?, '', 1, ?)`).run(slug, url, item);

describe('migration v53: app keys and private items', () => {
  it('adds an empty table and an empty column, and changes no page or item; again changes nothing', () => {
    createTracker({ name: 'Lamp', url: LAMP, user_id: 1 });
    const db = getDb();
    // As a build with v52 leaves it.
    db.exec('DROP TRIGGER private_item_makes_no_page; DROP TRIGGER private_item_gets_no_page; DROP INDEX idx_trackers_app_key');
    db.exec('ALTER TABLE trackers DROP COLUMN app_key_id; DROP TABLE app_keys; DELETE FROM schema_migrations WHERE version = 53');
    const rows = () => ['trackers', 'public_product_slugs', 'tracker_urls'].map(t => db.prepare(`SELECT * FROM ${t}`).all()) as Record<string, unknown>[][];
    const before = rows();
    initializeSchema();
    const [items, ...rest] = rows();
    expect(items).toEqual(before[0].map(t => ({ ...t, app_key_id: null })));
    expect(rest).toEqual(before.slice(1));
    expect(count('app_keys')).toBe(0);
    db.prepare('DELETE FROM schema_migrations WHERE version = 53').run();
    initializeSchema();
    expect(rows()).toEqual([items, ...rest]);
  });

  // A migration that makes `trackers` or `public_product_slugs` again drops
  // these; it has to make them again (migrations.ts, v53).
  it('the triggers that keep pages off private items are there after every migration', () => {
    expect(triggers()).toEqual(TRIGGERS);
  });

  it.each(['INSERT OR IGNORE', 'INSERT', 'INSERT OR REPLACE'])('%s makes no page for a private item, whoever runs it, and leaves an ordinary one', how => {
    const ordinary = createTracker({ name: 'Mug', url: MUG, user_id: 2 });
    const item = marked(LAMP);
    const before = pages();
    expect(before).toEqual([expect.objectContaining({ tracker_id: ordinary.id })]);
    expect(makePage(how, 'lamp-1', item.normalized_url!, item.id).changes).toBe(0);
    // Nor in the place of the ordinary item's page, by its address or its product.
    if (how !== 'INSERT') {
      makePage(how, before[0].slug, item.normalized_url!, item.id);
      makePage(how, 'mug-2', before[0].normalized_url, item.id);
    }
    expect(pages()).toEqual(before);
    // An ordinary item's page is made as before.
    expect(makePage(how, 'desk-1', 'other.example/desk', ordinary.id).changes).toBe(1);
  });

  it('an upsert neither makes one nor gives it one', () => {
    createTracker({ name: 'Mug', url: MUG, user_id: 2 });
    const before = pages();
    const item = marked(MUG);
    getDb().prepare(`INSERT INTO public_product_slugs (slug, normalized_url, display_name, created_at, tracker_id) VALUES ('x', ?, '', 1, ?)
      ON CONFLICT(normalized_url) DO UPDATE SET tracker_id = excluded.tracker_id`).run(before[0].normalized_url, item.id);
    expect(pages()).toEqual(before);
  });

  it('a page given to a private item goes to the next ordinary one, else to no item; one given to an ordinary item is as ever', () => {
    const first = createTracker({ name: 'Mug', url: MUG, user_id: 2 });
    const item = marked(MUG);
    const second = createTracker({ name: 'Mug', url: MUG, user_id: 1 });
    const give = (to: number) => getDb().prepare('UPDATE public_product_slugs SET tracker_id = ?').run(to);
    expect(pages()[0].tracker_id).toBe(first.id);
    // `first` moves on: an older build picks the oldest other item.
    give(item.id);
    expect(pages()[0].tracker_id).toBe(second.id);
    give(first.id);
    expect(pages()[0].tracker_id).toBe(first.id);
    getDb().prepare('DELETE FROM trackers WHERE id = ?').run(second.id);
    // Left with `first`, it would show the prices of what that item becomes.
    give(item.id);
    expect(pages()).toEqual([expect.objectContaining({ tracker_id: null })]);
    // Nor does a page with no item get one so.
    give(item.id);
    expect(pages()).toEqual([expect.objectContaining({ tracker_id: null })]);
  });

  it('that next one is the oldest ordinary item for the same product, and no other page changes', () => {
    marked(MUG);
    createTracker({ name: 'Desk', url: 'https://other.example/desk', user_id: 2 });
    const first = createTracker({ name: 'Mug', url: MUG, user_id: 2 });
    const item = marked(MUG, 2);
    const second = createTracker({ name: 'Mug', url: MUG, user_id: 1 });
    createTracker({ name: 'Mug', url: MUG, user_id: 1 });
    const before = pages();
    expect(before.map(p => p.tracker_id)).toContain(first.id);
    getDb().prepare('UPDATE public_product_slugs SET tracker_id = ? WHERE tracker_id = ?').run(item.id, first.id);
    expect(pages()).toEqual(before.map(p => (p.tracker_id === first.id ? { ...p, tracker_id: second.id } : p)));
  });

  it('every start takes pages off private items in a database that lost the triggers, once, and no others', () => {
    getDb().exec('DROP TRIGGER private_item_makes_no_page; DROP TRIGGER private_item_gets_no_page');
    const lamp = marked(LAMP);
    const mug = marked(MUG, 2);
    const ordinary = createTracker({ name: 'Mug', url: MUG, user_id: 2 });
    const other = createTracker({ name: 'Desk', url: 'https://other.example/desk', user_id: 2 });
    makePage('INSERT', 'lamp-1', lamp.normalized_url!, lamp.id);
    getDb().prepare("INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES ('old', 'lamp-1', 1)").run();
    getDb().prepare('UPDATE public_product_slugs SET tracker_id = ? WHERE normalized_url = ?').run(mug.id, mug.normalized_url);
    runMigrations();
    expect(pages().map(p => p.tracker_id)).toEqual([ordinary.id, other.id]);
    expect(count('public_product_slug_redirects')).toBe(0);
    const said = vi.mocked(logger.warn).mock.calls.filter(c => String(c[1]).includes('private items'));
    expect(said).toEqual([[{ moved: 1, deleted: 1 }, 'Took public pages off private items']]);
    const after = getDb().prepare('SELECT * FROM public_product_slugs').all();
    runMigrations();
    expect(getDb().prepare('SELECT * FROM public_product_slugs').all()).toEqual(after);
    expect(vi.mocked(logger.warn).mock.calls.filter(c => String(c[1]).includes('private items'))).toHaveLength(1);
  });

  it('deleting an item leaves its key; deleting the account takes both, and foreign keys stay clean', () => {
    const lamp = marked(LAMP);
    marked(MUG);
    marked(MUG, 2);
    getDb().prepare('DELETE FROM trackers WHERE id = ?').run(lamp.id);
    expect(count('app_keys')).toBe(3);
    expect(() => getDb().prepare('DELETE FROM app_keys WHERE user_id = 1').run()).toThrow(/FOREIGN KEY/); // its item would lose the mark
    getDb().prepare('DELETE FROM users WHERE id = 1').run();
    expect(count('app_keys')).toBe(1);
    expect(getDb().prepare('SELECT user_id FROM trackers').pluck().all()).toEqual([2]);
    expect(getDb().pragma('foreign_key_check')).toEqual([]);
  });
});
