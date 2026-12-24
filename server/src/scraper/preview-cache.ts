import type { TrackerUrlCondition } from '../db/queries.js';
import type { ScrapeOutcome } from './extractor.js';

/**
 * Page reads the server made to show a user a page before they save it, kept
 * briefly so that saving can record that read as the store's first
 * observation instead of throwing it away (the page would otherwise show no
 * price until the first scheduled check):
 * - the Add Tracker preview (POST /trackers/test-scrape);
 * - the check of a new link for a store (POST /trackers/:id/urls/:urlId/link/check).
 *
 * Only the server's own reads are kept, never a price sent by the client:
 * observations feed shared stats. A preview is keyed by user, URL, selector
 * and condition (which picks the offer read), so it is only ever used for the
 * same user's tracker on the same page and offer; the check of a new link
 * also by the item and the store it is for.
 * Used at most once, dropped after PREVIEW_TTL_MS, in memory (a restart just
 * means the page is read again) and bounded.
 */
export const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 500;

const reads = new Map<string, { outcome: ScrapeOutcome; at: number }>();

function remember(k: string, outcome: ScrapeOutcome, now: number): void {
  reads.delete(k); // re-insert at the end: Map order is age order
  reads.set(k, { outcome, at: now });
  for (const [oldKey, entry] of reads) {
    if (reads.size <= MAX_ENTRIES && now - entry.at <= PREVIEW_TTL_MS) break;
    reads.delete(oldKey);
  }
}

function take(k: string, now: number): { outcome: ScrapeOutcome; at: number } | null {
  const entry = reads.get(k);
  if (!entry) return null;
  reads.delete(k);
  return now - entry.at <= PREVIEW_TTL_MS && now >= entry.at ? entry : null;
}

/**
 * Callers pass the URL that is (or will be) fetched. It is keyed as the URL
 * parser resolves it, the same way the page load does: surrounding ASCII
 * spaces drop out, but a no-break space stays (encoded), so "X " never
 * matches "X". (String.trim() would strip both, and match pages that differ.)
 */
function pageOf(url: string): string {
  try { return new URL(url).href; } catch { return url; /* not a URL: keyed as given */ }
}

function key(userId: number, url: string, selector: string | null | undefined, condition: TrackerUrlCondition): string {
  return JSON.stringify([userId, pageOf(url), (selector ?? '').trim(), condition]);
}

export function rememberPreview(
  userId: number,
  url: string,
  selector: string | null | undefined,
  outcome: ScrapeOutcome,
  now: number = Date.now(),
  condition: TrackerUrlCondition = 'new',
): void {
  remember(key(userId, url, selector, condition), outcome, now);
}

/** Drop the preview for this user, URL, selector and condition (a newer read failed). */
export function forgetPreview(
  userId: number,
  url: string,
  selector: string | null | undefined,
  condition: TrackerUrlCondition = 'new',
): void {
  reads.delete(key(userId, url, selector, condition));
}

/** The preview for this user, URL, selector and condition, if fresh; it is used up. */
export function takePreview(
  userId: number,
  url: string,
  selector: string | null | undefined,
  now: number = Date.now(),
  condition: TrackerUrlCondition = 'new',
): ScrapeOutcome | null {
  return take(key(userId, url, selector, condition), now)?.outcome ?? null;
}

/** What the check of a new link belongs to: one user's change of one store of one item. */
export interface LinkCheckKey {
  userId: number;
  trackerId: number;
  trackerUrlId: number;
  url: string;
  selector: string | null;
  condition: TrackerUrlCondition;
}

const linkKey = (k: LinkCheckKey): string =>
  JSON.stringify(['link', k.userId, k.trackerId, k.trackerUrlId, pageOf(k.url), (k.selector ?? '').trim(), k.condition]);

export function rememberLinkCheck(k: LinkCheckKey, outcome: ScrapeOutcome, now: number = Date.now()): void {
  remember(linkKey(k), outcome, now);
}

export function forgetLinkCheck(k: LinkCheckKey): void {
  reads.delete(linkKey(k));
}

/** The check of this link for this store and when the page was read, if fresh; it is used up. */
export function takeLinkCheck(k: LinkCheckKey, now: number = Date.now()): { outcome: ScrapeOutcome; at: number } | null {
  return take(linkKey(k), now);
}

export function _resetPreviewsForTests(): void {
  reads.clear();
}

export function _previewCountForTests(): number {
  return reads.size;
}
