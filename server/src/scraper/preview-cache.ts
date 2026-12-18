import type { ScrapeOutcome } from './extractor.js';

/**
 * The page read made for the Add Tracker preview (POST /trackers/test-scrape),
 * kept briefly so that creating the tracker can record it as the tracker's
 * first observation instead of throwing it away (the page would otherwise
 * show no price until the first scheduled check).
 *
 * Only the server's own reads are kept, never a price sent by the client:
 * observations feed shared stats. Keyed by user, URL and selector, so a
 * preview is only ever used for the same user's tracker on the same page.
 * Used at most once, dropped after PREVIEW_TTL_MS, in memory (a restart just
 * means the first scheduled check fills the price, as before) and bounded.
 */
export const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 500;

const previews = new Map<string, { outcome: ScrapeOutcome; at: number }>();

function key(userId: number, url: string, selector: string | null | undefined): string {
  return JSON.stringify([userId, url.trim(), (selector ?? '').trim()]);
}

export function rememberPreview(
  userId: number,
  url: string,
  selector: string | null | undefined,
  outcome: ScrapeOutcome,
  now: number = Date.now(),
): void {
  const k = key(userId, url, selector);
  previews.delete(k); // re-insert at the end: Map order is age order
  previews.set(k, { outcome, at: now });
  for (const [oldKey, entry] of previews) {
    if (previews.size <= MAX_ENTRIES && now - entry.at <= PREVIEW_TTL_MS) break;
    previews.delete(oldKey);
  }
}

/** Drop the preview for this user, URL and selector (a newer read failed). */
export function forgetPreview(userId: number, url: string, selector: string | null | undefined): void {
  previews.delete(key(userId, url, selector));
}

/** The preview for this user, URL and selector, if fresh; it is used up. */
export function takePreview(
  userId: number,
  url: string,
  selector: string | null | undefined,
  now: number = Date.now(),
): ScrapeOutcome | null {
  const k = key(userId, url, selector);
  const entry = previews.get(k);
  if (!entry) return null;
  previews.delete(k);
  return now - entry.at <= PREVIEW_TTL_MS && now >= entry.at ? entry.outcome : null;
}

export function _resetPreviewsForTests(): void {
  previews.clear();
}

export function _previewCountForTests(): number {
  return previews.size;
}
