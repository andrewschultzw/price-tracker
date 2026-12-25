import { ScrapeError } from './retry.js';
import { EgressBlockedError, NOT_ALLOWED } from '../net/egress.js';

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
 *   not_allowed   the page (or a redirect from it) is at an address this
 *                 user may not reach (net/egress.ts). Since v29.
 *   left_shop     the link another app sent led to another shop, so nothing
 *                 was read. Stored as no_price with its own message, which
 *                 failureKindOf tells apart: the pages of an older build
 *                 have no words for it.
 *   internal      our own fault (a bug, the database), nothing to do with
 *                 the page. Since v29.
 */
export const FAILURE_KINDS = [
  'listing_gone',
  'captcha',
  'blocked',
  'no_price',
  'timeout',
  'network',
  'not_allowed',
  'left_shop',
  'internal',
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
  not_allowed: NOT_ALLOWED,
  left_shop: 'That link left the shop.',
  internal: 'Something went wrong checking this page. Try again later.',
};

/**
 * What to tell a user about a failed check, by kind. Never echoes an HTTP
 * status or the URL; the raw error goes to the logs instead.
 */
export function plainFailureMessage(kind: FailureKind): string {
  return PLAIN_MESSAGES[kind];
}

/** What happened, and what helps, for messages sent outside the app. */
const PROBLEM_MESSAGES: Record<FailureKind | 'unknown', string> = {
  listing_gone: 'This page is gone from the store.',
  blocked: "This store doesn't let us read its prices. Try the same product at another store.",
  captcha: "This store doesn't let us read its prices. Try the same product at another store.",
  no_price: "We can't find a price on this page. Check that the link opens the product.",
  not_allowed: "We can't check this address. Add the product's page at a store instead.",
  left_shop: "This link led to another shop, so we didn't read it.",
  timeout: "We couldn't load this page.",
  network: "We couldn't load this page.",
  internal: 'Something went wrong on our side.',
  // A failure from before kinds were kept.
  unknown: "We can't check this page.",
};

/** For the weekly email. */
export function problemMessage(kind: FailureKind | 'unknown'): string {
  return PROBLEM_MESSAGES[kind];
}

// The problem alert, sent once when a store stops being checked at its usual
// pace. It is tried again a day later (config.dormantBackoffDays), then less
// often, whatever the kind.
const TRY_AGAIN = " We'll try again in a day, so there's nothing to do yet.";
const ALERT_WHEN: Record<FailureKind, string> = {
  listing_gone: " We'll look again in a day, in case it comes back.",
  blocked: '',
  captcha: '',
  no_price: " We'll look again in a day.",
  not_allowed: '',
  left_shop: " We'll look again in a day.",
  timeout: TRY_AGAIN,
  network: TRY_AGAIN,
  internal: TRY_AGAIN,
};

/** What the problem alert says, and where to go from there. */
export function problemAlertText(kind: FailureKind): string {
  return `${PROBLEM_MESSAGES[kind]}${ALERT_WHEN[kind]} Open the item in Price Tracker to see more.`;
}

/**
 * Kinds whose raw error message is nothing but a status or intercept echo
 * ("HTTP 403 from <url>", "Bot check / challenge page (HTTP 503) for <url>"),
 * or says nothing the user can act on, so the plain message loses nothing.
 */
const PLAIN_STORED_KINDS: ReadonlySet<FailureKind> = new Set([
  'blocked', 'captcha', 'listing_gone', 'not_allowed', 'left_shop', 'internal',
]);

/**
 * The last_error to store for a failed scheduled check. Our own scrape
 * errors (ScrapeError) keep their message for timeouts, network and no-price
 * failures, which carry detail worth keeping on the tracker page. Anything
 * else (a library's or the runtime's message, which can name internals)
 * gets the plain message; the caller logs the raw error.
 */
export function storedFailureMessage(kind: FailureKind, err: unknown): string {
  if (PLAIN_STORED_KINDS.has(kind) || !(err instanceof ScrapeError)) return plainFailureMessage(kind);
  return err.message;
}

/** The failure_kind to store with it (left_shop, above). */
export const storedFailureKind = (kind: FailureKind): FailureKind => (kind === 'left_shop' ? 'no_price' : kind);

/** Why a store's last check failed; 'unknown' for a failure from before kinds were kept. */
export function failureKindOf(store: { status: string; failure_kind: FailureKind | null; last_error: string | null }): FailureKind | 'unknown' {
  if (store.status === 'blocked') return 'blocked';
  if (store.failure_kind === 'no_price' && store.last_error === PLAIN_MESSAGES.left_shop) return 'left_shop';
  return store.failure_kind ?? 'unknown';
}

export function failureKindForHttpStatus(status: number): FailureKind {
  if (status === 404 || status === 410) return 'listing_gone';
  if (status === 403 || status === 429) return 'blocked';
  return 'network';
}

// Socket and DNS failures from Node, and Chromium's net:: errors and
// crashes as Playwright reports them.
const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE',
]);
// Also the far end misbehaving through egressFetch (redirect loops,
// oversized or cut-off bodies) and a page crashing the browser.
const NETWORK_MESSAGE = new RegExp([
  'net::ERR_', 'socket hang up', 'Target page, context or browser has been closed', 'browser has disconnected',
  'too many redirects', 'response from \\S+ over \\d+ bytes', 'closed before a response', 'Premature close',
  'page crashed', 'Protocol error', 'took over \\d+ms', 'no response from \\S+ in \\d+ms',
].join('|'), 'i');

/**
 * Classify a scrape error. Throw sites in browser.ts / extractor.ts tag
 * their ScrapeErrors with a kind; this falls back to the HTTP status and
 * then the message for errors that weren't tagged. Our own untagged
 * ScrapeErrors are page-loading failures ('network'); any other error is
 * 'network' only when it is one (a socket code, a browser net:: error or
 * crash), and 'internal' otherwise.
 */
export function classifyFailure(err: unknown): FailureKind {
  if (err instanceof EgressBlockedError) return 'not_allowed';
  if (err instanceof ScrapeError) {
    if (err.kind) return err.kind;
    if (err.retailerBlocked) return 'blocked';
    if (err.httpStatus !== undefined) return failureKindForHttpStatus(err.httpStatus);
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/captcha|bot check/i.test(msg)) return 'captcha';
  if (/timed? ?out|timeout/i.test(msg)) return 'timeout';
  if (/could not extract price|without a recognizable price/i.test(msg)) return 'no_price';
  if (err instanceof ScrapeError) return 'network';
  const code = (err as { code?: unknown } | null)?.code;
  if ((typeof code === 'string' && NETWORK_CODES.has(code)) || NETWORK_MESSAGE.test(msg)) return 'network';
  return 'internal';
}
