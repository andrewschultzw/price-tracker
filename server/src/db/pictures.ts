/**
 * Which picture an item has (table tracker_pictures, migration v51): one line
 * per store a picture was fetched from, or tried. The item shows its first
 * store's; another store's only while no store before it has one.
 *
 * A line goes with its store. A changed link is a new store (db/link-change.ts),
 * so a changed link or a removed store takes its picture with it at once: the
 * foreign keys see to that, in an older build too. The file follows at the
 * nightly clean-up.
 */
import { isShortLinkUrl, normalizeTrackerUrl } from '../lib/normalize-url.js';
import { PICTURE_LIMITS as L } from '../pictures/limits.js';
import { getDb } from './connection.js';

export interface PictureStore {
  id: number;
  tracker_id: number;
  url: string;
}

interface PictureLine {
  file_id: string | null;
  failures: number;
  next_try_at: string;
}

const lineOf = (storeId: number): PictureLine | undefined =>
  getDb().prepare('SELECT file_id, failures, next_try_at FROM tracker_pictures WHERE store_id = ?').get(storeId) as PictureLine | undefined;

/** Whether a store before this one (`me`) in the item has a picture. */
const EARLIER_HAS_ONE = `EXISTS (
  SELECT 1 FROM tracker_pictures p JOIN tracker_urls s ON s.id = p.store_id
  WHERE p.tracker_id = me.tracker_id AND p.file_id IS NOT NULL AND s.position < me.position)`;

/** Whose item it is. */
export function ownerOf(trackerId: number): number | null {
  return (getDb().prepare('SELECT user_id FROM trackers WHERE id = ?').pluck().get(trackerId) as number | null | undefined) ?? null;
}

/** Whether this store's picture is wanted now. `exists`: whether a picture's file is there. */
export function pictureDue(storeId: number, exists: (fileId: string) => boolean, nowMs: number): boolean {
  const wanted = getDb().prepare(`SELECT NOT ${EARLIER_HAS_ONE} FROM tracker_urls me WHERE me.id = ?`).pluck().get(storeId);
  if (!wanted) return false; // or the store is gone
  const line = lineOf(storeId);
  if (!line || Date.parse(line.next_try_at) <= nowMs) return true;
  // Its file was lost: a restored backup has none.
  return line.file_id !== null && line.failures === 0 && !exists(line.file_id);
}

/**
 * Make this the item's picture. Returns whether it was taken (the store may
 * have gone, or an earlier one got a picture, while this one was fetched) and
 * the files nothing points at any more.
 */
export function savePicture(
  store: PictureStore,
  file: { id: string; bytes: number; width: number; height: number },
  nowMs: number,
): { saved: boolean; dropped: string[] } {
  const db = getDb();
  return db.transaction(() => {
    const wanted = db.prepare(`SELECT NOT ${EARLIER_HAS_ONE} FROM tracker_urls me WHERE me.id = ? AND me.tracker_id = ? AND me.url = ?`)
      .pluck().get(store.id, store.tracker_id, store.url);
    if (!wanted) return { saved: false, dropped: [file.id] };
    const dropped = db.prepare('SELECT file_id FROM tracker_pictures WHERE tracker_id = ? AND file_id IS NOT NULL')
      .pluck().all(store.tracker_id) as string[];
    const now = new Date(nowMs).toISOString();
    // One picture per item. A later store's is wanted again once this one is gone.
    db.prepare(`
      UPDATE tracker_pictures SET file_id = NULL, bytes = NULL, width = NULL, height = NULL, next_try_at = ?
      WHERE tracker_id = ? AND store_id <> ? AND file_id IS NOT NULL
    `).run(now, store.tracker_id, store.id);
    db.prepare(`
      INSERT OR REPLACE INTO tracker_pictures (store_id, tracker_id, file_id, bytes, width, height, fetched_at, failures, next_try_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(store.id, store.tracker_id, file.id, file.bytes, file.width, file.height, now, new Date(nowMs + L.refreshMs).toISOString());
    return { saved: true, dropped };
  })();
}

/** Note a failed fetch. A picture the store already has stays. Returns the next try, or null when the store is gone. */
export function pictureFailed(store: PictureStore, nowMs: number): string | null {
  const db = getDb();
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM tracker_urls WHERE id = ? AND tracker_id = ?').get(store.id, store.tracker_id)) return null;
    const failures = (lineOf(store.id)?.failures ?? 0) + 1;
    const next = new Date(nowMs + L.retryMs[Math.min(failures, L.retryMs.length) - 1]).toISOString();
    db.prepare(`
      INSERT INTO tracker_pictures (store_id, tracker_id, failures, next_try_at) VALUES (@id, @trackerId, @failures, @next)
      ON CONFLICT(store_id) DO UPDATE SET failures = @failures, next_try_at = @next
    `).run({ id: store.id, trackerId: store.tracker_id, failures, next });
    return next;
  })();
}

/** The picture each of these items shows; items without one are left out. */
export function picturesOf(trackerIds: number[]): Map<number, string> {
  const rows = getDb().prepare(`
    SELECT tracker_id, file_id FROM tracker_pictures
    WHERE file_id IS NOT NULL AND tracker_id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(trackerIds)) as { tracker_id: number; file_id: string }[];
  return new Map(rows.map(r => [r.tracker_id, r.file_id]));
}

export function pictureInUse(fileId: string): boolean {
  return getDb().prepare('SELECT 1 FROM tracker_pictures WHERE file_id = ?').get(fileId) !== undefined;
}

export function picturesInUse(): Set<string> {
  return new Set(getDb().prepare('SELECT file_id FROM tracker_pictures WHERE file_id IS NOT NULL').pluck().all() as string[]);
}

/**
 * Whether the page with this key is the store's own product, not one its link
 * was sent on to: it is the link's own page, or every price this store has
 * was read there (a link that redirects, but always has). A short link names
 * no page until it is followed.
 */
export function isStoresPage(store: { id: number; url: string }, pageKey: string): boolean {
  if (normalizeTrackerUrl(store.url) === pageKey) return true;
  const { here, elsewhere } = getDb().prepare(`
    SELECT COALESCE(SUM(page_key = @pageKey), 0) AS here, COALESCE(SUM(page_key <> @pageKey), 0) AS elsewhere
    FROM price_history WHERE tracker_url_id = @id AND page_key IS NOT NULL AND page_key <> ''
  `).get({ id: store.id, pageKey }) as { here: number; elsewhere: number };
  return elsewhere === 0 && (here > 0 || isShortLinkUrl(store.url));
}
