/**
 * From a store's page to the item's picture. A check that read the page offers
 * the picture's address (scheduler/cron.ts); if one is wanted, it is fetched
 * afterwards, one at a time over the whole app, so it never holds up a price
 * and never fails a check.
 */
import PQueue from 'p-queue';
import { ownerOf, pictureDue, pictureFailed, picturesInUse, savePicture, type PictureStore } from '../db/pictures.js';
import { logger } from '../logger.js';
import { EgressBlockedError } from '../net/egress.js';
import { isShopifyUrl, shopifyBackoffUntil } from '../scraper/shopify-pool.js';
import { fetchPicture } from './fetch.js';
import { makePicture } from './image.js';
import { PICTURE_LIMITS as L } from './limits.js';
import { folderBytes, FULL_GRACE_MS, pictureExists, removeOrphans, removePicture, writePicture } from './storage.js';

const queue = new PQueue({ concurrency: 1 });
/** Stores whose picture waits or is being fetched, and whose they are. */
const waiting = new Map<number, number | null>();
let stopping = new AbortController();
let gapMs: number = L.gapMs;
let fullSince: number | null = null;
let fullLoggedAt: number | null = null;

/** Offer the picture a store's page names. Returns whether it will be fetched. Never throws. */
export function offerPicture(store: PictureStore, address: string): boolean {
  const { id, tracker_id, url } = store;
  try {
    if (stopping.signal.aborted || waiting.has(id) || waiting.size >= L.maxWaiting) return false;
    if (!pictureDue(id, pictureExists, Date.now())) return false;
    // Shopify asked us to slow down: at a later check.
    if (isShopifyUrl(url) && shopifyBackoffUntil() !== null) return false;
    // One user's many slow stores don't keep everybody else's waiting.
    const owner = ownerOf(tracker_id);
    if ([...waiting.values()].filter(o => o === owner).length >= L.maxWaitingPerUser) return false;
    waiting.set(id, owner);
    void queue.add(() => getPicture({ id, tracker_id, url }, address))
      .catch(err => logger.error({ err, trackerId: tracker_id, trackerUrlId: id }, 'pictures: failed'))
      .finally(() => waiting.delete(id));
    return true;
  } catch (err) {
    logger.error({ err, trackerId: tracker_id, trackerUrlId: id }, 'pictures: could not offer a picture');
    return false;
  }
}

async function getPicture(store: PictureStore, address: string): Promise<void> {
  const { signal } = stopping;
  // Asked again: while this waited, the store may have gone or an earlier one got a picture.
  if (signal.aborted || !pictureDue(store.id, pictureExists, Date.now()) || folderIsFull()) return;
  const ids = { trackerId: store.tracker_id, trackerUrlId: store.id };
  try {
    const picture = await makePicture(await fetchPicture(address, signal));
    if (signal.aborted) return;
    // Nothing is awaited from here on: the file and its line land together.
    const id = writePicture(picture.data);
    let dropped = [id];
    try {
      const done = savePicture(store, { id, bytes: picture.data.length, width: picture.width, height: picture.height }, Date.now());
      dropped = done.dropped;
      if (done.saved) logger.info({ ...ids, bytes: picture.data.length }, 'pictures: saved');
    } finally {
      dropped.forEach(removePicture);
    }
  } catch (err) {
    if (signal.aborted) return; // the app is stopping: not the store's fault
    const nextTryAt = pictureFailed(store, Date.now());
    const reason = err instanceof EgressBlockedError ? err.reason : err instanceof Error ? err.message : String(err);
    logger.warn({ ...ids, host: hostOf(address), reason, nextTryAt }, 'pictures: could not get one');
  }
  await pause(signal);
}

function hostOf(address: string): string {
  try { return new URL(address).hostname; } catch { return ''; }
}

/** The gap before the next one. */
function pause(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, gapMs);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Whether one more might not fit, even without the files no item uses any more. Logged at most once a day. */
function folderIsFull(): boolean {
  if (fullSince !== null && Date.now() - fullSince < L.fullPauseMs) return true;
  fullSince = null;
  const fits = (bytes: number): boolean => bytes + L.outputMaxBytes <= L.folderMaxBytes;
  let bytes = folderBytes();
  if (!fits(bytes) && removeOrphans(picturesInUse, Date.now(), FULL_GRACE_MS)) bytes = folderBytes();
  if (fits(bytes)) return false;
  fullSince = Date.now();
  if (fullLoggedAt === null || Date.now() - fullLoggedAt >= 24 * 60 * 60 * 1000) {
    fullLoggedAt = Date.now();
    logger.error({ bytes, limit: L.folderMaxBytes }, 'pictures: the folder is full, no new pictures are fetched');
  }
  return true;
}

/** Nightly: remove the files no item uses. */
export function sweepPictures(nowMs: number = Date.now()): number {
  const removed = removeOrphans(picturesInUse, nowMs);
  if (removed) logger.info({ removed }, 'pictures: removed files no item uses');
  return removed;
}

/** At shutdown: drop what waits, stop the one under way, and wait until it has ended. */
export async function stopPictures(): Promise<void> {
  stopping.abort(new Error('the app is stopping'));
  queue.clear();
  await queue.onIdle();
}

export const _test = {
  idle: () => queue.onIdle(),
  reset: (gap = 0) => { stopping = new AbortController(); waiting.clear(); fullSince = null; fullLoggedAt = null; gapMs = gap; },
};
