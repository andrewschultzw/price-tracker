import { canonicalDomain } from '../lib/domains.js';
import { sleep } from '../lib/sleep.js';

/**
 * At least five seconds between two loads of one store's pages that a user
 * asked for: the preview on the add page, and each line of "Several links".
 * Scheduled checks never wait here (they have their own spacing), but their
 * loads count as loads. A store's short links and its other countries'
 * sites are the same store. In memory: after a restart the first load just
 * doesn't wait.
 */
export const STORE_GAP_MS = 5_000;
/** A line that has waited this long takes the store's next turn; it still keeps the gap to what users asked for. */
export const LINE_PATIENCE_MS = 60_000;
/** Previews one user can have waiting; each holds up others at that store by one gap. */
export const PREVIEWS_WAITING_PER_USER = 3;

interface Store {
  /** When a page was last loaded because a user asked. */
  asked: number;
  /** When a check last loaded one. */
  checked: number;
  /** Previews waiting for their turn: they go before a line of many. */
  previews: number;
  /** A line that has waited long enough has the next turn: previews go after it. */
  promised: boolean;
}
const stores = new Map<string, Store>();
const previewsOf = new Map<number, number>();

function storeAt(url: string, now: number): Store {
  for (const [name, s] of stores) {
    if (s.previews === 0 && !s.promised && now - Math.max(s.asked, s.checked) > STORE_GAP_MS) stores.delete(name);
  }
  const name = canonicalDomain(url);
  let store = stores.get(name);
  if (!store) stores.set(name, store = { asked: -Infinity, checked: -Infinity, previews: 0, promised: false });
  return store;
}

/** A page of this store is about to be loaded by something that doesn't wait here: a check, say. */
export function noteLoad(url: string, now: number = Date.now()): void {
  storeAt(url, now).checked = now;
}

/**
 * How long until a line of many, waiting since `since`, should ask for its
 * store's turn: when the store is free, or its patience is over.
 */
export function lineWaitMs(url: string, since: number, now: number = Date.now()): number {
  const s = storeAt(url, now);
  const patience = Math.max(0, since + LINE_PATIENCE_MS - now);
  const gap = s.previews > 0 ? STORE_GAP_MS : Math.max(0, Math.max(s.asked, s.checked) + STORE_GAP_MS - now);
  return Math.min(gap, patience);
}

/**
 * Take the store's turn for a line, right before its load. False when
 * something else loaded the store meanwhile, or the line was stopped. A line
 * whose patience is over is not sent back: it waits here for the very next
 * turn, five seconds at most.
 */
export async function takeLineTurn(url: string, since: number, signal: AbortSignal): Promise<boolean> {
  if (lineWaitMs(url, since) > 0) return false;
  const store = storeAt(url, Date.now());
  if (Date.now() - since >= LINE_PATIENCE_MS) {
    store.promised = true;
    try {
      // Again after waking: a timer may fire a moment early.
      for (let wait = gapAfter(store.asked); wait > 0; wait = gapAfter(store.asked)) {
        await sleep(wait, signal);
        if (signal.aborted) return false;
      }
    } finally {
      store.promised = false;
    }
  }
  store.asked = Date.now();
  return true;
}

const gapAfter = (load: number): number => load + STORE_GAP_MS - Date.now();

export class TooManyPreviewsError extends Error {}

/**
 * Wait for a preview's turn at its store: none, unless a page of it was
 * loaded in the last five seconds. Throws TooManyPreviewsError when this
 * user already has as many waiting as allowed.
 */
export async function previewTurn(url: string, userId: number): Promise<void> {
  const mine = previewsOf.get(userId) ?? 0;
  if (mine >= PREVIEWS_WAITING_PER_USER) throw new TooManyPreviewsError();
  if (canonicalDomain(url) === '') return; // not an address: nothing will be loaded
  const store = storeAt(url, Date.now());
  // Only the checks before it: later ones of a busy store must not keep it waiting.
  const { checked } = store;
  previewsOf.set(userId, mine + 1);
  store.previews++;
  try {
    for (;;) {
      let wait = gapAfter(Math.max(store.asked, checked));
      if (!(wait > 0)) {
        if (!store.promised) {
          store.asked = Date.now();
          return;
        }
        wait = STORE_GAP_MS; // a line loads it now
      }
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  } finally {
    store.previews--;
    const left = (previewsOf.get(userId) ?? 1) - 1;
    if (left > 0) previewsOf.set(userId, left); else previewsOf.delete(userId);
  }
}

/** Test hook. */
export function _resetStoreGapForTests(): void {
  stores.clear();
  previewsOf.clear();
}
