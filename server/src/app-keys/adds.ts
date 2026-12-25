import { hashOf } from '../db/app-adds.js';
import { getDb } from '../db/connection.js';
import { sqlTime } from '../db/inactivity.js';
import { createTracker, deleteTracker, getTrackerById, getTrackerUrlsForTracker, storeCurrency } from '../db/queries.js';
import { itemWith } from '../db/same-item.js';
import { currencyFor } from '../lib/currency.js';
import { canonicalSellerUrl, isShortLinkUrl } from '../lib/normalize-url.js';
import { newItemName } from '../lib/placeholder-name.js';
import { logger } from '../logger.js';
import { assertAllowedUrl, checkLiteralHost, EgressBlockedError, PUBLIC_ONLY } from '../net/egress.js';
import { removePicture } from '../pictures/storage.js';
import { isBlockedRetailerHost } from '../scraper/blocked-retailers.js';
import { failureKindOf, type FailureKind } from '../scraper/failure-kind.js';
import { appKeyWorks, type AppKeyRef } from './keys.js';
import { isTouched, type MadeAs } from './touched.js';

/**
 * What another app does with an app key: add an item, look it up, undo it
 * (routes/app-items.ts). It names each add by a ref of its own, so an add sent
 * again gives the same item, and an undo sent before its add stops that one.
 *
 * One line per ref in app_key_adds (migration v54). It holds no link, name or
 * price; once its item is gone, only hashes and dates are left of it.
 */

export const REF = /^[A-Za-z0-9_-]{8,80}$/;
export const LINK_MAX_LENGTH = 2_000;
/** An alert's title has the shop's name up to twice, and a chat app takes 256 characters. */
const HOST_MAX_LENGTH = 100;
/** Per key in any 24 hours, counted from the database. An add or undo sent again isn't counted. */
export const ADDS_PER_DAY = 20;
export const UNDOS_PER_DAY = 20;
/** How long a line without an item is kept: far longer than anyone sends something again. */
export const KEEP_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

interface Add extends Omit<MadeAs, 'tracker_id'> {
  id: number;
  content_hash: string | null;
  outcome: 'added' | 'already_there' | 'undone' | 'never_added';
  tracker_id: number | null;
  target_pending: number;
  target_dropped: number;
}

/** What the other app is told. Never the item's name or link. */
export type ItemState =
  | { state: 'already_there' | 'removed' | 'undone' | 'never_added' }
  | {
    state: 'added';
    reading: 'waiting' | 'read' | 'sold_out' | 'cant_read';
    /** Why it can't be read. An address that isn't public is 'network' too, as one that doesn't exist: only the owner is told which. */
    reason?: FailureKind | 'unknown';
    price: number | null;
    currency: string | null;
    target: number | null;
    /** 'waiting': 10% below the first price read. 'other_currency': the one sent was taken off. */
    target_state: 'waiting' | 'set' | 'none' | 'other_currency';
    item_id: number;
  };

export type Refusal =
  | { refused: 'key' | 'not_found' | 'different_content' | 'link_not_allowed' | 'shop_not_readable' | 'other_currency' | 'touched' }
  | { refused: 'daily_limit' | 'too_many_calls'; retryAfterSeconds: number };

export type Answer = { add: number; item: ItemState; made?: boolean } | Refusal;

export interface Content {
  link: string;
  target: number | null;
  currency: string | null;
}

const find = (key: AppKeyRef, ref: string): Add | undefined =>
  getDb().prepare('SELECT * FROM app_key_adds WHERE app_key_id = ? AND ref = ?').get(key.id, ref) as Add | undefined;

const contentHash = (ref: string, c: Content): string => hashOf(JSON.stringify([ref, c.link, c.target, c.currency]));

const toldReason = (kind: FailureKind | 'unknown') => (kind === 'not_allowed' ? 'network' : kind);

function stateOf(add: Add): ItemState {
  if (add.outcome !== 'added') return { state: add.outcome };
  const item = add.tracker_id === null ? undefined : getTrackerById(add.tracker_id);
  if (!item) return { state: 'removed' };
  const stores = getTrackerUrlsForTracker(item.id);
  const failing = stores.every(s => s.status !== 'active' || s.consecutive_failures > 0);
  const price = item.last_price;
  // With a price from before, only when no store has it now.
  const soldOut = price === null ? stores.some(s => s.availability === 'out_of_stock') : stores.every(s => s.availability === 'out_of_stock');
  const target_state = add.target_dropped === 1 && item.threshold_price === null ? 'other_currency'
    : item.threshold_price !== null ? 'set' : add.target_pending === 1 && add.store_id !== null ? 'waiting' : 'none';
  return {
    state: 'added',
    reading: failing ? 'cant_read' : soldOut ? 'sold_out' : price !== null ? 'read' : 'waiting',
    ...(failing ? { reason: toldReason(failureKindOf(stores[0])) } : {}),
    price,
    currency: price === null ? null : storeCurrency(item.normalized_url, item.url),
    target: item.threshold_price,
    target_state,
    item_id: item.id,
  };
}

/** Seconds until the key may do one more, or null when it may now. */
function waitFor(key: AppKeyRef, what: 'adds' | 'undos', now: number): number | null {
  const [when, limit] = what === 'adds' ? ["CASE WHEN outcome <> 'never_added' THEN created_at END", ADDS_PER_DAY] : ['undone_at', UNDOS_PER_DAY];
  const oldest = getDb().prepare(`
    SELECT at FROM (SELECT ${when} AS at FROM app_key_adds WHERE app_key_id = ?) WHERE at > ? ORDER BY at DESC LIMIT 1 OFFSET ?
  `).pluck().get(key.id, new Date(now - DAY_MS).toISOString(), limit - 1) as string | undefined;
  return oldest === undefined ? null : Math.max(1, Math.ceil((Date.parse(oldest) + DAY_MS - now) / 1000));
}

/** The answer an earlier line for this ref gives, or null when there is none. `content` null: it wasn't readable. */
export function repeated(key: AppKeyRef, ref: string, content: Content | null): Answer | null {
  const add = find(key, ref);
  if (!add) return null;
  // Undone, also before anything was added: whatever is sent now comes too late.
  if (add.outcome === 'undone' || add.outcome === 'never_added') return { add: add.id, item: { state: 'undone' } };
  if (content === null) return null;
  if (add.content_hash !== contentHash(ref, content)) return { refused: 'different_content' };
  return { add: add.id, item: stateOf(add) };
}

/** Whether a link is one a key may add, by its text alone. */
function isPlainLink(link: string): boolean {
  if (link.length > LINK_MAX_LENGTH || !/^https:\/\/[^\s\p{Cc}]+$/iu.test(link) || !URL.canParse(link)) return false;
  const { username, password, port, hostname } = new URL(link);
  // A name as shops have them: the item is called after it until its page is read.
  return username === '' && password === '' && port === '' && hostname.length <= HOST_MAX_LENGTH && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hostname);
}

/** The address checks of each key that has any: how many, and the last one's end. */
const checking = new Map<number, { count: number; last: Promise<void> }>();
/** How many a key may have at a time, the one under way included. */
export const CHECKS_PER_KEY = 10;
const CHECKS_RETRY_SECONDS = 10;
/** The longest one address check is waited for. */
export const CHECK_LIMIT_MS = 5_000;
/** Checks given up on whose lookup is still under way, over all keys. */
let leftBehind = 0;

/**
 * Check a link's address. A name lookup can't be stopped, and the whole app
 * can do only a few at once. So one that takes too long is left behind, and
 * until it ends no other name is looked up here. Both count as a lookup that
 * fails for now: the page's own load looks the name up again, and refuses an
 * address inside.
 */
async function checkAddress(key: AppKeyRef, url: string): Promise<void> {
  if (leftBehind > 0) return checkLiteralHost(new URL(url).hostname, PUBLIC_ONLY);
  const check = assertAllowedUrl(url, PUBLIC_ONLY, { mustExist: true });
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), CHECK_LIMIT_MS); });
  try {
    if (await Promise.race([check, tooLong]) !== true) return;
  } finally {
    clearTimeout(timer);
  }
  leftBehind++;
  logger.warn({ appKeyId: key.id, leftBehind }, 'app key: an address check took too long; going on without it');
  const over = (): void => { leftBehind--; };
  check.then(over, over);
}

/**
 * Why a link's address may not be read, or null. One at a time per key: name
 * lookups share a few threads with the rest of the app. `still` is asked when
 * its turn comes: what was fine before may not be by then.
 */
async function addressRefusal(key: AppKeyRef, url: string, still: () => Refusal | null): Promise<Refusal | null> {
  const before = checking.get(key.id) ?? { count: 0, last: Promise.resolve() };
  if (before.count >= CHECKS_PER_KEY) return { refused: 'too_many_calls', retryAfterSeconds: CHECKS_RETRY_SECONDS };
  const mine = before.last.then(async () => {
    const refusal = still();
    if (!refusal) await checkAddress(key, url);
    return refusal;
  });
  // The next one's turn, however this one ends; it is answered below.
  checking.set(key.id, { count: before.count + 1, last: mine.then(() => {}, () => {}) });
  try {
    return await mine;
  } catch (err) {
    if (err instanceof EgressBlockedError) return { refused: 'link_not_allowed' };
    throw err;
  } finally {
    const now = checking.get(key.id)!;
    if (now.count === 1) checking.delete(key.id);
    else now.count--;
  }
}

/** Add an item, or give the one this ref added before. No page is loaded: the scheduler reads it on its next tick. */
export async function addItem(key: AppKeyRef, ref: string, content: Content, now: number = Date.now()): Promise<Answer> {
  const before = repeated(key, ref, content);
  if (before) return before;
  if (!isPlainLink(content.link)) return { refused: 'link_not_allowed' };
  const url = canonicalSellerUrl(content.link);
  if (isBlockedRetailerHost(url)) return { refused: 'shop_not_readable' };
  // A short link names no store yet: its first read decides (foreignTarget).
  if (content.currency !== null && !isShortLinkUrl(url) && currencyFor(url) !== content.currency) return { refused: 'other_currency' };
  const called = Date.now();
  const later = () => now + (Date.now() - called);
  const mayAdd = (at: number): Refusal | null => {
    if (!appKeyWorks(key.id, at)) return { refused: 'key' };
    const wait = waitFor(key, 'adds', at);
    return wait === null ? null : { refused: 'daily_limit', retryAfterSeconds: wait };
  };
  const refusal = mayAdd(now) ?? await addressRefusal(key, url, () => mayAdd(later()));
  if (refusal) return refusal;

  // The address check took a while: look at everything again, and write in one go.
  const db = getDb();
  return db.transaction((): Answer => {
    const at = later();
    if (!appKeyWorks(key.id, at)) return { refused: 'key' };
    const meanwhile = repeated(key, ref, content);
    if (meanwhile) return meanwhile;
    const full = mayAdd(at);
    if (full) return full;

    const line = db.prepare(`
      INSERT INTO app_key_adds (app_key_id, ref, content_hash, outcome, tracker_id, store_id, target_pending, target_currency, target_set, name_hash, created_at)
      VALUES (@key, @ref, @content, @outcome, @item, @store, @pending, @currency, @target, @name, @at)
    `);
    const common = { key: key.id, ref, content: contentHash(ref, content), at: new Date(at).toISOString() };
    if (itemWith(key.userId, [url])) {
      const id = Number(line.run({ ...common, outcome: 'already_there', item: null, store: null, pending: 0, currency: null, target: null, name: null }).lastInsertRowid);
      return { add: id, item: { state: 'already_there' } };
    }
    const name = newItemName(new URL(url).hostname.replace(/^www\./, ''));
    const item = createTracker({ user_id: key.userId, name, url, threshold_price: content.target, app_key_id: key.id });
    const id = Number(line.run({
      ...common, outcome: 'added', item: item.id, store: getTrackerUrlsForTracker(item.id)[0].id,
      pending: content.target === null ? 1 : 0, currency: content.currency, target: content.target, name: hashOf(name),
    }).lastInsertRowid);
    // The account is in use (db/inactivity.ts).
    db.prepare('UPDATE users SET last_add_at = ? WHERE id = ?').run(sqlTime(new Date(at)), key.userId);
    return { add: id, item: stateOf(find(key, ref)!), made: true };
  })();
}

export function lookUp(key: AppKeyRef, ref: string): Answer {
  const add = find(key, ref);
  return add ? { add: add.id, item: stateOf(add) } : { refused: 'not_found' };
}

/**
 * Delete the item this ref added, unless its owner changed something on it
 * since. The look and the delete are one transaction in the one process that
 * writes: an edit is either before it (and the item stays) or finds no item.
 */
export function undoItem(key: AppKeyRef, ref: string, now: number = Date.now()): Answer {
  const db = getDb();
  const at = new Date(now).toISOString();
  let pictures: string[] = [];
  const answer = db.transaction((): Answer => {
    const add = find(key, ref);
    // 'already_there' is the owner's own item: nothing to undo.
    if (add && (add.outcome !== 'added' || add.tracker_id === null)) return { add: add.id, item: stateOf(add) };
    const full = waitFor(key, 'undos', now);
    if (full !== null) return { refused: 'daily_limit', retryAfterSeconds: full };
    if (!add) {
      const id = Number(db.prepare(
        "INSERT INTO app_key_adds (app_key_id, ref, outcome, created_at, undone_at) VALUES (?, ?, 'never_added', ?, ?)",
      ).run(key.id, ref, at, at).lastInsertRowid);
      return { add: id, item: { state: 'never_added' } };
    }
    if (isTouched({ ...add, tracker_id: add.tracker_id! })) return { refused: 'touched' };
    pictures = db.prepare('SELECT file_id FROM tracker_pictures WHERE tracker_id = ? AND file_id IS NOT NULL').pluck().all(add.tracker_id) as string[];
    if (!deleteTracker(add.tracker_id!, key.userId)) throw new Error('an item to undo was not deleted');
    db.prepare(`
      UPDATE app_key_adds SET outcome = 'undone', undone_at = ?, target_pending = 0, target_currency = NULL, target_set = NULL,
        target_dropped = 0, name_hash = NULL WHERE id = ?
    `).run(at, add.id);
    return { add: add.id, item: { state: 'undone' } };
  })();
  // No row points at them any more.
  pictures.forEach(removePicture);
  return answer;
}

/** Daily: delete the lines without an item that no retry can still ask for. */
export function sweepAppAdds(now: number = Date.now()): number {
  return getDb().prepare('DELETE FROM app_key_adds WHERE tracker_id IS NULL AND COALESCE(undone_at, created_at) < ?')
    .run(new Date(now - KEEP_DAYS * DAY_MS).toISOString()).changes;
}
