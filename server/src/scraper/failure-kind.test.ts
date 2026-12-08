import { describe, it, expect } from 'vitest';
import { classifyFailure, failureKindForHttpStatus } from './failure-kind.js';
import { ScrapeError } from './retry.js';

describe('failureKindForHttpStatus', () => {
  it.each([
    [404, 'listing_gone'],
    [410, 'listing_gone'],
    [403, 'blocked'],
    [429, 'blocked'],
    [400, 'network'],
    [503, 'network'],
  ])('%i → %s', (status, kind) => {
    expect(failureKindForHttpStatus(status)).toBe(kind);
  });
});

describe('classifyFailure', () => {
  it('uses the kind a throw site tagged', () => {
    expect(classifyFailure(new ScrapeError('x', true, undefined, false, 'captcha'))).toBe('captcha');
    // The tag wins over the status (a WAF 403 tagged blocked stays blocked).
    expect(classifyFailure(new ScrapeError('x', false, 404, false, 'no_price'))).toBe('no_price');
  });

  it('falls back to retailerBlocked, then the HTTP status', () => {
    expect(classifyFailure(new ScrapeError('x', false, 403, true))).toBe('blocked');
    expect(classifyFailure(new ScrapeError('HTTP 410 from u', false, 410))).toBe('listing_gone');
    expect(classifyFailure(new ScrapeError('HTTP 403 from u', false, 403))).toBe('blocked');
  });

  it('reads untagged messages', () => {
    expect(classifyFailure(new Error('Bot check / captcha page detected for u'))).toBe('captcha');
    expect(classifyFailure(new Error('page.goto: Timeout 30000ms exceeded'))).toBe('timeout');
    expect(classifyFailure(new Error('Could not extract price from u'))).toBe('no_price');
    expect(classifyFailure(new Error('Amazon page rendered without a recognizable price block'))).toBe('no_price');
  });

  it('calls anything unrecognised network, including non-Error throws', () => {
    expect(classifyFailure(new Error('Target page, context or browser has been closed'))).toBe('network');
    expect(classifyFailure('weird')).toBe('network');
    expect(classifyFailure(undefined)).toBe('network');
  });
});
