import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// Only the page load and the sender are fakes: the readers and the check are real.
vi.mock('../scraper/browser.js', () => ({ fetchPageContent: vi.fn() }));
vi.mock('../net/egress.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../net/egress.js')>()),
  assertAllowedUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
  sendDiscordBasketAlert: vi.fn().mockResolvedValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, setSetting, getTrackerUrlById, addPriceRecord, updateTrackerUrl, updateTrackerUrlCondition, createProject, addProjectTracker, type TrackerUrlCondition } from '../db/queries.js';
import { assignOrphanedSettingsToUser } from '../db/user-queries.js';
import { fetchPageContent } from '../scraper/browser.js';
import { sendDiscordPriceAlert, sendDiscordBasketAlert } from '../notifications/discord.js';
import { checkTrackerUrl } from './cron.js';

/**
 * The first checks after the app learns to tell a page's offers apart by
 * condition: a store's last price may be another offer's.
 */
const URL = 'https://shop.example/item/widget';
const S = 'https://schema.org/';
type O = { price: number; condition?: 'New' | 'Refurbished' | 'Used'; stock?: 'InStock' | 'OutOfStock' };

function pageWith(...offers: O[]) {
  const ld = {
    '@type': 'Product', name: 'Widget',
    offers: offers.map(o => ({
      '@type': 'Offer', price: o.price, availability: S + (o.stock ?? 'InStock'),
      ...(o.condition ? { itemCondition: `${S}${o.condition}Condition` } : {}),
    })),
  };
  vi.mocked(fetchPageContent).mockResolvedValue({
    html: `<html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body></body></html>`,
    finalUrl: URL,
  } as never);
}

let userId: number;
let trackerId: number;
let sellerId: number;

/** A store as the build before left it: 40 days at `price`, last read then. */
function storeAt(price: number, opts: { condition?: TrackerUrlCondition; target?: number | null; availability?: string } = {}) {
  userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('t@example.test', 'h', 'T', 'user', 1)`,
  ).run().lastInsertRowid);
  setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/fake', userId);
  trackerId = createTracker({ name: 'Widget', url: URL, threshold_price: opts.target ?? null, user_id: userId, condition: opts.condition }).id;
  sellerId = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(trackerId) as { id: number }).id;
  for (let d = 40; d >= 1; d--) {
    const id = Number(addPriceRecord(trackerId, price, 'USD', sellerId, 'json-ld', '')?.id);
    getDb().prepare(`UPDATE price_history SET scraped_at = datetime('now', ?) WHERE id = ?`).run(`-${d} days`, id);
  }
  updateTrackerUrl(sellerId, { last_price: price, availability: opts.availability ?? 'in_stock' });
}
const alerts = () => vi.mocked(sendDiscordPriceAlert).mock.calls.map(c => c[1]);

beforeEach(() => {
  vi.clearAllMocks();
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('a store labelled New whose last price was another offer', () => {
  it('refurbished $216 before, new $249 now: recorded, nothing sent', async () => {
    storeAt(216, { target: 220 });
    pageWith({ price: 216, condition: 'Refurbished' }, { price: 249, condition: 'New' });
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!.last_price).toBe(249);
    expect(alerts()).toEqual([]);
  });

  it('used $260 before, new $249 now: not a drop, neither for the target nor as a record low', async () => {
    storeAt(260, { target: 250 });
    pageWith({ price: 260, condition: 'Used' }, { price: 249, condition: 'New' });
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!.last_price).toBe(249);
    expect(alerts()).toEqual([]);
  });

  it('and from the next check on the new price alerts like any other', async () => {
    storeAt(260, { target: 250 });
    pageWith({ price: 260, condition: 'Used' }, { price: 249, condition: 'New' });
    await checkTrackerUrl(sellerId);
    await checkTrackerUrl(sellerId);
    expect(alerts()).toEqual([249]);
  });

  it('control: a real drop of the new offer is announced on the same kind of page', async () => {
    storeAt(260, { target: 250 });
    pageWith({ price: 216, condition: 'Refurbished' }, { price: 249, condition: 'New' });
    await checkTrackerUrl(sellerId);
    expect(alerts()).toEqual([249]);
  });
});

describe('only the first reading after the change is held back', () => {
  it('new and refurbished at the same price, then new drops below the target: announced at once', async () => {
    storeAt(260, { target: 250 });
    pageWith({ price: 260, condition: 'Refurbished' }, { price: 260, condition: 'New' });
    await checkTrackerUrl(sellerId);
    expect(alerts()).toEqual([]);
    pageWith({ price: 260, condition: 'Refurbished' }, { price: 220, condition: 'New' });
    await checkTrackerUrl(sellerId);
    expect(alerts()).toEqual([220]);
  });

  it('starting the app again moves nothing', async () => {
    const since = () => (getDb().prepare(`SELECT value FROM settings WHERE user_id IS NULL AND key = 'offer_condition_since'`).all());
    getDb().prepare(`UPDATE settings SET value = '2026-01-02 03:04:05' WHERE key = 'offer_condition_since'`).run();
    initializeSchema();
    expect(since()).toEqual([{ value: '2026-01-02 03:04:05' }]);
    // Nor does the first account, which is given the settings that have no owner.
    storeAt(260);
    assignOrphanedSettingsToUser(userId);
    initializeSchema();
    expect(since()).toEqual([{ value: '2026-01-02 03:04:05' }]);
  });

  it("a project isn't told about it either, until the next check", async () => {
    storeAt(260);
    const p = createProject({ user_id: userId, name: 'Desk', target_total: 250 });
    addProjectTracker({ project_id: p, tracker_id: trackerId });
    pageWith({ price: 260, condition: 'Used' }, { price: 249, condition: 'New' });
    const settle = () => new Promise(r => setTimeout(r, 50));
    await checkTrackerUrl(sellerId);
    await settle();
    expect(sendDiscordBasketAlert).not.toHaveBeenCalled();
    await checkTrackerUrl(sellerId);
    await settle();
    expect(sendDiscordBasketAlert).toHaveBeenCalledTimes(1);
  });
});

describe('back in stock', () => {
  it('a store relabelled while its page was loading sends nothing on the next check', async () => {
    storeAt(249);
    pageWith({ price: 249, condition: 'New', stock: 'OutOfStock' }, { price: 216, condition: 'Refurbished' });
    const checking = checkTrackerUrl(sellerId);
    updateTrackerUrlCondition(sellerId, trackerId, userId, 'refurb');
    await checking;
    expect(getTrackerUrlById(sellerId)!.availability).toBe('unknown');
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)).toMatchObject({ availability: 'in_stock', last_price: 216 });
    expect(alerts()).toEqual([]);
  });

  it('a store relabelled while its old offer was sold out sends nothing on the next check', async () => {
    storeAt(249, { availability: 'out_of_stock' });
    pageWith({ price: 249, condition: 'New', stock: 'OutOfStock' }, { price: 216, condition: 'Refurbished' });
    updateTrackerUrlCondition(sellerId, trackerId, userId, 'new'); // the label it had: nothing changes
    expect(getTrackerUrlById(sellerId)!.availability).toBe('out_of_stock');
    updateTrackerUrlCondition(sellerId, trackerId, userId, 'refurb');
    expect(getTrackerUrlById(sellerId)!.availability).toBe('unknown');
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)).toMatchObject({ availability: 'in_stock', last_price: 216 });
    expect(alerts()).toEqual([]);
  });

  it('still sold out everywhere: nothing sent', async () => {
    storeAt(249, { availability: 'out_of_stock' });
    pageWith({ price: 216, condition: 'Refurbished', stock: 'OutOfStock' }, { price: 249, condition: 'New', stock: 'OutOfStock' });
    await checkTrackerUrl(sellerId);
    expect(alerts()).toEqual([]);
  });

  it('read as in stock before only for its refurbished offer: goes out of stock quietly, then one true alert when new is back', async () => {
    storeAt(216, { target: 220 });
    pageWith({ price: 216, condition: 'Refurbished' }, { price: 249, condition: 'New', stock: 'OutOfStock' });
    await checkTrackerUrl(sellerId);
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!.availability).toBe('out_of_stock');
    expect(alerts()).toEqual([]);

    pageWith({ price: 216, condition: 'Refurbished' }, { price: 249, condition: 'New' });
    await checkTrackerUrl(sellerId);
    expect(alerts()).toEqual([249]);
  });
});

it('a store labelled Refurbished moves to the refurbished offer, and may send its one real alert', async () => {
  storeAt(249, { condition: 'refurb', target: 220 });
  pageWith({ price: 249, condition: 'New' }, { price: 216, condition: 'Refurbished' });
  await checkTrackerUrl(sellerId);
  await checkTrackerUrl(sellerId);
  expect(getTrackerUrlById(sellerId)!.last_price).toBe(216);
  expect(alerts()).toEqual([216]);
});
