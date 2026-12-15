/**
 * Pure helpers for the companion extension (background.js), kept apart so
 * they can be tested with node:test. No chrome.* here.
 */

/** How long to let a loaded page sit before reading it: 8-20 s, like a
 *  person glancing at it, and long enough for scripts to fill the price. */
export function dwellMs(rand = Math.random) {
  return 8_000 + Math.floor(rand() * 12_000);
}

/** The extension only ever opens plain http(s) URLs the worker gave it. */
export function isOpenableUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** A tab parked on a human check is re-read after each navigation, and
 *  also every few minutes (some checks clear without navigating). */
export const RECAPTURE_EVERY_MS = 5 * 60_000;

/** A page whose post to the worker failed is read and sent again this soon. */
export const RETRY_POST_MS = 30_000;

export function recaptureDue(entry, now) {
  const since = now - (entry.lastCaptureAt ?? 0);
  if (entry.retry) return since >= RETRY_POST_MS;
  return entry.state === 'waiting' && since >= RECAPTURE_EVERY_MS;
}

/** A tab still loading after this is closed, so one stuck page can't block
 *  every later job (the worker gives the job back after 3 minutes too). */
export const LOADING_GIVE_UP_MS = 4 * 60_000;

export function loadingStale(entry, now) {
  return entry.state === 'loading' && now - (entry.openedAt ?? 0) >= LOADING_GIVE_UP_MS;
}

/** What the worker's POST /page takes. */
export function pagePayload(jobId, page, httpStatus) {
  return {
    job_id: jobId,
    html: page.html,
    final_url: page.url,
    ...(Number.isInteger(httpStatus) ? { http_status: httpStatus } : {}),
  };
}

/** Read in the page: the rendered DOM, where the tab ended up, its title. */
export function readPage() {
  return { html: document.documentElement.outerHTML, url: location.href, title: document.title };
}
