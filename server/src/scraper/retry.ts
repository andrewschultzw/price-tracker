/**
 * Generic retry helper with exponential backoff, plus a structured error
 * class the scrape pipeline uses to signal whether a failure is worth
 * retrying.
 *
 * Design rationale:
 *  - Transient failures (network blips, 5xx, timeouts) should retry so one
 *    bad minute doesn't trip the consecutive_failures counter.
 *  - Deterministic failures (4xx, page-shape mismatches, CAPTCHAs) should
 *    fail fast — retrying wastes time and doesn't change the outcome.
 *  - The classifier (`isRetryable`) is injectable so tests can drive
 *    different scenarios without mocking the clock or Playwright.
 *  - `sleep` is injectable so tests run instantly instead of waiting for
 *    real delays.
 */

import type { FailureKind } from './failure-kind.js';

export class ScrapeError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly httpStatus?: number,
    // True when the failure is a retailer WAF blanket-blocking our IP
    // (Akamai 403, Cloudflare 1020, etc.). The scheduler treats this as a
    // distinct state — sellers get marked status='blocked' and skipped on
    // future ticks rather than counted as flaky errors. Never retryable:
    // the next attempt is the same IP hitting the same WAF.
    public readonly retailerBlocked: boolean = false,
    // Why it failed, for tracker_urls.failure_kind. Optional: untagged
    // errors are classified from httpStatus / message (failure-kind.ts).
    public readonly kind?: FailureKind,
  ) {
    super(message);
    this.name = 'ScrapeError';
  }
}

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  isRetryable: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
  /** No further attempt starts after this moment (epoch ms). */
  retryUntil?: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

/**
 * Run `fn` up to `maxRetries + 1` times with exponential backoff (base,
 * base*3, base*9, ...). Stops immediately on any non-retryable error.
 * Returns the successful result, or re-throws the last error if every
 * attempt failed.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep;
  const maxAttempts = opts.maxRetries + 1;
  let lastErr: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;

      // Final attempt — no more retries regardless of classification
      if (attempt === maxAttempts - 1) break;

      // Deterministic failure — don't waste time retrying
      if (!opts.isRetryable(err)) break;

      const delayMs = opts.baseDelayMs * Math.pow(3, attempt);
      if (opts.retryUntil !== undefined && Date.now() + delayMs > opts.retryUntil) break;
      opts.onRetry?.(err, attempt + 1, delayMs);
      await sleep(delayMs);
    }
  }

  throw lastErr;
}
