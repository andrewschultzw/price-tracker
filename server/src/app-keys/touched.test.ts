import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import dns from 'dns';

vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { addTrackerUrl, getTrackerUrlsForTracker, updateTracker } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { addTag, removeTag } from '../db/tags.js';
import { updateSchema } from '../routes/trackers.js';
import { addItem, undoItem } from './adds.js';
import { createAppKey, type AppKeyRef } from './keys.js';
import { AS_MADE, OWNERS_TABLES } from './touched.js';

// Made-up data only.
let key: AppKeyRef;
let item: number;
let store: number;

beforeEach(async () => {
  resetCrypto();
  initSettingsCrypto(Buffer.alloc(32, 7).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  db.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('ann@household.example', 'h', 'Ann')").run();
  vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => cb(null, [{ address: '203.0.114.10', family: 4 }])) as typeof dns.lookup);
  const made = createAppKey(1, 'Helper');
  if (!made.ok) throw new Error('no key');
  key = { id: made.summary.id, userId: 1 };
  const a = await addItem(key, 'send-0001', { link: 'https://shop.example/lamp', target: 20, currency: 'USD' });
  if ('refused' in a || a.item.state !== 'added') throw new Error('no item');
  item = a.item.item_id;
  store = getTrackerUrlsForTracker(item)[0].id;
});
afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});

const run = (sql: string, ...v: unknown[]) => getDb().prepare(sql).run(...v);
const undo = () => { const a = undoItem(key, 'send-0001'); return 'refused' in a ? a.refused : a.item.state; };

/** Another value for each field the owner can edit. */
const EDITS: Record<string, unknown> = {
  name: 'Hall lamp', threshold_price: 21, status: 'paused', check_interval_minutes: 60, css_selector: '.price',
  doorbuster_start_at: '2027-01-01T00:00:00Z', doorbuster_end_at: '2027-01-02T00:00:00Z', doorbuster_interval_minutes: 5,
  is_wishlisted: 1, buy_armed: 1, buy_quantity: 2, low_alert_mode: 'off', count_all_conditions: 1, below_usual_pct: 10, any_drop: 1,
};

/** Tables that point at an item or a store of it but hold nothing of its owner's. */
const NOT_THE_OWNERS = [
  'tracker_urls', // compared store by store
  'price_history', 'notifications', 'tracker_pictures', 'email_outbox', 'browser_jobs', 'browser_box_loads', // the app's own work
  'public_product_slugs', // never a private item's
  'app_key_adds',
];

describe('what counts as touched', () => {
  it('knows every field the owner can edit', () => {
    const fields = Object.keys(updateSchema.shape).sort();
    expect([...Object.keys(AS_MADE), 'name', 'threshold_price', 'status'].sort()).toEqual(fields);
    expect(Object.keys(EDITS).sort()).toEqual(fields);
  });

  it('knows every table that points at an item or a store', () => {
    const db = getDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
    const pointing = tables.filter(t => (db.pragma(`foreign_key_list(${t})`) as { table: string }[]).some(k => k.table === 'trackers' || k.table === 'tracker_urls'));
    expect([...OWNERS_TABLES, ...NOT_THE_OWNERS].sort()).toEqual(pointing.sort());
  });

  it('starts an item as it says', () => {
    expect(getDb().prepare(`SELECT ${Object.keys(AS_MADE).join(', ')} FROM trackers WHERE id = ?`).get(item)).toEqual(AS_MADE);
    expect(undo()).toBe('undone');
  });

  it.each(Object.entries(EDITS))('%s changed; put back, it isn\'t', (field, value) => {
    const before = getDb().prepare(`SELECT ${field} FROM trackers WHERE id = ?`).pluck().get(item);
    updateTracker(item, { [field]: value }, 1);
    expect(undo()).toBe('touched');
    updateTracker(item, { [field]: before }, 1);
    expect(undo()).toBe('undone');
  });

  it('a target cleared, or a rule turned off that never was on', () => {
    updateTracker(item, { any_drop: 0 } as never, 1);
    updateTracker(item, { threshold_price: null }, 1);
    expect(undo()).toBe('touched');
    updateTracker(item, { threshold_price: 20 }, 1);
    expect(undo()).toBe('undone');
  });

  it('bought counts; the app\'s own error and blocked don\'t', () => {
    run("UPDATE trackers SET status = 'purchased'");
    expect(undo()).toBe('touched');
    run("UPDATE trackers SET status = 'error', consecutive_failures = 3, last_error = 'x', last_price = 5");
    run("UPDATE tracker_urls SET status = 'blocked'");
    expect(undo()).toBe('undone');
  });

  it('stores: another one, another label, or not the one it was made with', () => {
    const other = addTrackerUrl(item, 'https://other.example/lamp');
    expect(undo()).toBe('touched');
    run('DELETE FROM tracker_urls WHERE id = ?', store);
    expect(undo()).toBe('touched');
    run('DELETE FROM trackers WHERE id = ?', item);
    expect(other.id).not.toBe(store);
  });
  it('a store with another label', () => {
    run("UPDATE tracker_urls SET condition = 'refurb'");
    expect(undo()).toBe('touched');
  });

  it.each<[string, () => void]>([
    ['item_tags', () => { addTag(item, 1, 'hall'); }],
    ['project_trackers', () => { run("INSERT INTO projects (user_id, name, target_total) VALUES (1, 'Hall', 60)"); run('INSERT INTO project_trackers (project_id, tracker_id) VALUES (1, ?)', item); }],
    ['replaced_links', () => { run("INSERT INTO replaced_links (tracker_id, url, condition, store_id) VALUES (?, 'https://x.example', 'new', ?)", item, store); }],
    ['purchases', () => { run("INSERT INTO purchases (tracker_id, purchase_price, first_price, purchased_at) VALUES (?, 5, 6, '2027-01-01')", item); }],
    ['purchase_intents', () => { run("INSERT INTO purchase_intents (token, tracker_id, asin, price_at_arm, threshold_at_arm, quantity, status, expires_at) VALUES ('t', ?, 'B0TESTAAAA', 5, 6, 1, 'expired', '2027-01-01')", item); }],
    ['wishlist_claims', () => { run("INSERT INTO wishlist_claims (tracker_id, claim_token, claimed_at) VALUES (?, 'x', 1)", item); }],
  ])('something of the owner\'s in %s', (table, put) => {
    expect(OWNERS_TABLES).toContain(table);
    put();
    expect(getDb().prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(1);
    expect(undo()).toBe('touched');
  });
  it('a tag taken off again', () => {
    addTag(item, 1, 'hall');
    removeTag(item, 'hall');
    expect(undo()).toBe('undone');
  });
});
