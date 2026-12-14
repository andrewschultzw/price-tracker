import { ScrapeError } from './retry.js';

/**
 * Why a seller's last check failed. Stored on tracker_urls.failure_kind
 * (migration v23), cleared on success, grouped in the dashboard's Errors view.
 *
 *   listing_gone  HTTP 404/410, or the model saw a removed-listing page.
 *                 Not retried on the fast schedule: straight to dormant.
 *   captcha       a bot-check / captcha intercept page
 *   blocked       a WAF or access-denied 403/429
 *   no_price      the page loaded but no strategy found a price
 *   timeout       navigation or the hard scrape ceiling timed out
 *   network       anything else on the way to the page (DNS, reset, 5xx,
 *                 other 4xx, browser crashes)
 */
export const FAILURE_KINDS = [
  'listing_gone',
  'captcha',
  'blocked',
  'no_price',
  'timeout',
  'network',
] as const;

export type FailureKind = (typeof FAILURE_KINDS)[number];

// Also RETAILER_BLOCKED_ERROR_MESSAGE (blocked-retailers.ts), so a seller
// parked as blocked and a form error read the same.
const BLOCKED_MESSAGE = "This store blocks automated requests, so Price Tracker can't read this page.";

const PLAIN_MESSAGES: Record<FailureKind, string> = {
  blocked: BLOCKED_MESSAGE,
  // A bot-check / challenge page is the same thing to the user: the store
  // won't let an automatic check through.
  captcha: BLOCKED_MESSAGE,
  // Covers both a 404/410 and a page the AI fallback judged a removed listing.
  listing_gone: 'This listing looks removed, or the page wasn\'t found. Check the link.',
  timeout: 'The page took too long to load. Try again later.',
  // Also covers server-side faults (a browser crash), so it doesn't blame the link.
  network: "Couldn't load this page right now. Try again later.",
  no_price: "Couldn't find a price on this page.",
};

/**
 * What to tell a user about a failed check, by kind. Never echoes an HTTP
 * status or the URL; the raw error goes to the logs instead.
 */
export function plainFailureMessage(kind: FailureKind): string {
  return PLAIN_MESSAGES[kind];
}

/**
 * Kinds whose raw error message is nothing but a status or intercept echo
 * ("HTTP 403 from <url>", "Bot check / challenge page (HTTP 503) for <url>"),
 * so the plain message loses nothing.
 */
const PLAIN_STORED_KINDS: ReadonlySet<FailureKind> = new Set(['blocked', 'captcha', 'listing_gone']);

/**
 * The last_error to store for a failed scheduled check: the plain message
 * for status-echo kinds, the raw message otherwise (timeouts, network and
 * no-price errors carry detail worth keeping on the tracker page).
 */
export function storedFailureMessage(kind: FailureKind, rawMessage: string): string {
  return PLAIN_STORED_KINDS.has(kind) ? plainFailureMessage(kind) : rawMessage;
}

export function failureKindForHttpStatus(status: number): FailureKind {
  if (status === 404 || status === 410) return 'listing_gone';
  if (status === 403 || status === 429) return 'blocked';
  return 'network';
}

/**
 * Classify a scrape error. Throw sites in browser.ts / extractor.ts tag
 * their ScrapeErrors with a kind; this falls back to the HTTP status and
 * then the message for errors that weren't tagged (third-party throws,
 * older code paths), and to 'network' for anything unrecognised.
 */
export function classifyFailure(err: unknown): FailureKind {
  if (err instanceof ScrapeError) {
    if (err.kind) return err.kind;
    if (err.retailerBlocked) return 'blocked';
    if (err.httpStatus !== undefined) return failureKindForHttpStatus(err.httpStatus);
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/captcha|bot check/i.test(msg)) return 'captcha';
  if (/timed? ?out|timeout/i.test(msg)) return 'timeout';
  if (/could not extract price|without a recognizable price/i.test(msg)) return 'no_price';
  return 'network';
}
