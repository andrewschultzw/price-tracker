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
