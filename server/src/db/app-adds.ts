import { createHash } from 'crypto';
import { currencyFor } from '../lib/currency.js';
import { isShortLinkUrl } from '../lib/normalize-url.js';
import { getDb } from './connection.js';

/**
 * What the rest of the app writes down about an item another app added
 * (app_key_adds, migration v54; app-keys/adds.ts adds and undoes them): the
 * store made with it, the name and target the app gave it, and whether its
 * first target is still to come. An Undo compares the item with these, so
 * whatever the app itself changes on such an item is noted here in the same
 * transaction.
 *
 * Nothing here does anything for an item its owner added.
 */

export const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The app named the item after its page. */
export function noteGivenName(trackerId: number, name: string): void {
  getDb().prepare('UPDATE app_key_adds SET name_hash = ? WHERE tracker_id = ? AND name_hash IS NOT NULL').run(hashOf(name), trackerId);
}

/** The owner asked for this item too, and was told it is there: no Undo takes it from them now. */
export function noteAskedFor(trackerId: number): void {
  getDb().prepare('UPDATE app_key_adds SET name_hash = NULL WHERE tracker_id = ?').run(trackerId);
}

/**
 * The owner is about to give the item another target (or none): from now on it
 * is theirs. The first read sets none, also if they clear it again before.
 */
export function noteOwnTarget(trackerId: number, target: number | null): void {
  getDb().prepare(`
    UPDATE app_key_adds SET target_pending = 0, target_currency = NULL, target_dropped = 0
    WHERE tracker_id = @id AND (SELECT threshold_price FROM trackers WHERE id = @id) IS NOT @target
  `).run({ id: trackerId, target });
}

/** The owner put another link in a store's place: the target still comes from it, but it may be any shop's. */
export function noteReplacedStore(oldStoreId: number, newStoreId: number): void {
  getDb().prepare('UPDATE app_key_adds SET store_id = ?, link_changed = 1 WHERE store_id = ?').run(newStoreId, oldStoreId);
}

/** Whether this store still has the link the other app sent: that one may not lead to another shop. */
export function hasSentLink(storeId: number): boolean {
  return getDb().prepare('SELECT 1 FROM app_key_adds WHERE store_id = ? AND link_changed = 0').get(storeId) !== undefined;
}

/** Where a price was read, as far as its currency goes. */
export interface ReadIn {
  currency: string;
  /** It is known which page it was read on. */
  placed: boolean;
  /** The store's link is a short one, which doesn't say what shop it leads to. */
  short: boolean;
}

/**
 * Whether the target the other app sent says nothing about a price just read,
 * because it is an amount in another currency, or may be. 'taken_off': so it
 * is for the item, and the target is gone. 'not_here': only this read may not
 * use it, at a store its owner added or when its page isn't known. A target
 * the owner set since is theirs: null.
 */
export function foreignTarget(trackerId: number, storeId: number, read: ReadIn): 'taken_off' | 'not_here' | null {
  const db = getDb();
  return db.transaction(() => {
    const add = db.prepare(`
      SELECT a.id, a.store_id, a.target_currency FROM app_key_adds a JOIN trackers t ON t.id = a.tracker_id
      WHERE a.tracker_id = ? AND a.target_currency IS NOT NULL AND t.threshold_price = a.target_set
    `).get(trackerId) as { id: number; store_id: number | null; target_currency: string } | undefined;
    if (!add) return null;
    if (read.short && !read.placed) return 'not_here';
    if (add.target_currency === read.currency) return null;
    // Its own store decides (also with another link by now). When that one is
    // gone, any does, once none is left that has the target's currency.
    if (!read.placed || (add.store_id !== null && add.store_id !== storeId)) return 'not_here';
    if (add.store_id === null) {
      const links = db.prepare('SELECT url FROM tracker_urls WHERE tracker_id = ? AND id <> ?').pluck().all(trackerId, storeId) as string[];
      if (links.some(url => isShortLinkUrl(url) || currencyFor(url) === add.target_currency)) return 'not_here';
    }
    db.prepare("UPDATE trackers SET threshold_price = NULL, updated_at = datetime('now') WHERE id = ?").run(trackerId);
    db.prepare('UPDATE app_key_adds SET target_set = NULL, target_currency = NULL, target_dropped = 1 WHERE id = ?').run(add.id);
    return 'taken_off';
  })();
}

/** 10% below a price, rounded down to what the currency has: cents, or whole yen. Null when nothing is left. */
export function tenPercentBelow(price: number, currency: string): number | null {
  const parts = currency === 'JPY' ? 1 : 100;
  const target = Math.floor((Math.round(price * parts) * 9) / 10) / parts;
  return target > 0 ? target : null;
}

/** A price just read on a store's page. */
export interface GoodRead {
  price: number;
  currency: string;
  /** Read by the model, not from the page's own data. */
  byAi: boolean;
  /** The app doubts it: held (scheduler/page-wide-hold.ts), or so low that it may be a misread. */
  doubted: boolean;
  /** Its store counts for the item. */
  counts: boolean;
  /** It is known which page it was read on. */
  placed: boolean;
}

/**
 * The first good read of an item added without a target sets one, 10% below.
 * Only from the store the other app added, or the link its owner put in that
 * one's place. Call it in the transaction that stores the read. Returns the
 * target, if it set one.
 */
export function setFirstTarget(trackerId: number, storeId: number, read: GoodRead): number | null {
  if (read.doubted || !read.counts || !read.placed || read.byAi || read.price <= 0) return null;
  const db = getDb();
  const target = tenPercentBelow(read.price, read.currency);
  const due = db.prepare(`
    UPDATE app_key_adds SET target_pending = 0, target_set = ? WHERE tracker_id = ? AND store_id = ? AND target_pending = 1
      AND (SELECT threshold_price FROM trackers WHERE id = tracker_id) IS NULL
  `).run(target, trackerId, storeId).changes > 0;
  if (!due || target === null) return null;
  db.prepare("UPDATE trackers SET threshold_price = ?, updated_at = datetime('now') WHERE id = ?").run(target, trackerId);
  return target;
}
