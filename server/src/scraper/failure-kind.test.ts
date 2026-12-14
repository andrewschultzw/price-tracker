import { describe, it, expect } from 'vitest';
import {
  classifyFailure,
  failureKindForHttpStatus,
  plainFailureMessage,
  storedFailureMessage,
  FAILURE_KINDS,
} from './failure-kind.js';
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

describe('plainFailureMessage', () => {
  it('blocked and captcha read as the store blocking automatic checks', () => {
    for (const kind of ['blocked', 'captcha'] as const) {
      expect(plainFailureMessage(kind)).toBe(
        "This store blocks automated requests, so Price Tracker can't read this page.",
      );
    }
  });

  it('a missing page and an unreachable page read differently from blocked', () => {
    expect(plainFailureMessage('listing_gone')).toMatch(/wasn't found/);
    expect(plainFailureMessage('network')).toMatch(/Couldn't load this page/);
    // A server-side fault is classed network too: don't blame the user's link.
    expect(plainFailureMessage('network')).not.toMatch(/link/i);
    expect(plainFailureMessage('timeout')).toMatch(/too long to load/);
    expect(plainFailureMessage('no_price')).toMatch(/Couldn't find a price/);
  });

  it('no message leaks an HTTP status or suggests the browser extension', () => {
    for (const kind of FAILURE_KINDS) {
      expect(plainFailureMessage(kind)).not.toMatch(/HTTP|\b4\d\d\b|extension/i);
    }
  });
});

describe('storedFailureMessage', () => {
  it('replaces status-echo errors with the plain message', () => {
    expect(storedFailureMessage('blocked', 'HTTP 403 from https://shop.example/p')).toBe(plainFailureMessage('blocked'));
    expect(storedFailureMessage('captcha', 'Bot check / captcha page detected for u')).toBe(plainFailureMessage('captcha'));
    expect(storedFailureMessage('listing_gone', 'HTTP 404 from u')).toBe(plainFailureMessage('listing_gone'));
  });

  it('keeps the detail of errors that carry more than a status', () => {
    const raw = 'Failed to load u: net::ERR_NAME_NOT_RESOLVED';
    expect(storedFailureMessage('network', raw)).toBe(raw);
    expect(storedFailureMessage('timeout', 'page.goto: Timeout 30000ms exceeded')).toBe('page.goto: Timeout 30000ms exceeded');
    expect(storedFailureMessage('no_price', 'Could not extract price from u')).toBe('Could not extract price from u');
  });
});
