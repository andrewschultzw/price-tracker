import { describe, it, expect } from 'vitest';
import {
  classifyFailure,
  failureKindForHttpStatus,
  failureKindOf,
  plainFailureMessage,
  problemAlertText,
  storedFailureKind,
  storedFailureMessage,
  FAILURE_KINDS,
} from './failure-kind.js';
import { ScrapeError } from './retry.js';
import { EgressBlockedError } from '../net/egress.js';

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

describe('problemAlertText', () => {
  it('says for every kind what happened and where to go, in plain words', () => {
    for (const kind of FAILURE_KINDS) {
      expect(problemAlertText(kind)).toMatch(/^\S.{25,}\. Open the item in Price Tracker to see more\.$/);
      expect(problemAlertText(kind)).not.toMatch(/dormant|scrape|backoff|captcha|paste|new link/i);
    }
  });

  it('asks for nothing yet where waiting may fix it', () => {
    for (const kind of ['timeout', 'network', 'internal'] as const) expect(problemAlertText(kind)).toContain("nothing to do yet");
    for (const kind of ['listing_gone', 'no_price', 'blocked', 'captcha', 'not_allowed', 'left_shop'] as const) expect(problemAlertText(kind)).not.toContain('nothing to do');
  });
});

describe('a store as it is stored', () => {
  const stored = (kind: (typeof FAILURE_KINDS)[number]) =>
    ({ status: 'active', failure_kind: storedFailureKind(kind), last_error: storedFailureMessage(kind, new ScrapeError('x', false, undefined, false, kind)) });

  it('gives back every kind', () => {
    for (const kind of FAILURE_KINDS) expect(failureKindOf(stored(kind))).toBe(kind);
  });

  it('has no kind the pages of an older build lack', () => {
    expect(stored('left_shop').failure_kind).toBe('no_price');
  });

  it('is blocked when parked as blocked, and unknown without a kind', () => {
    expect(failureKindOf({ status: 'blocked', failure_kind: 'no_price', last_error: null })).toBe('blocked');
    expect(failureKindOf({ status: 'active', failure_kind: null, last_error: 'That link left the shop.' })).toBe('unknown');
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

  it('calls socket, DNS and browser failures network', () => {
    expect(classifyFailure(new Error('Target page, context or browser has been closed'))).toBe('network');
    expect(classifyFailure(new Error('page.goto: net::ERR_CONNECTION_RESET at u'))).toBe('network');
    expect(classifyFailure(Object.assign(new Error('getaddrinfo ENOTFOUND shop.example'), { code: 'ENOTFOUND' })))
      .toBe('network');
    expect(classifyFailure(new Error('socket hang up'))).toBe('network');
    // The far end misbehaving (egressFetch) and a page crashing the browser.
    expect(classifyFailure(new Error('too many redirects from https://shop.example'))).toBe('network');
    expect(classifyFailure(new Error('response from shop.example over 5242880 bytes'))).toBe('network');
    expect(classifyFailure(new Error('Premature close'))).toBe('network');
    expect(classifyFailure(new Error('page.content: Navigation failed because page crashed!'))).toBe('network');
    expect(classifyFailure(new Error('Protocol error (Page.navigate): Target closed'))).toBe('network');
    // Our own untagged scrape error is a page-loading failure.
    expect(classifyFailure(new ScrapeError('Failed to load u', true))).toBe('network');
  });

  it('calls anything else internal (a bug or the database), not network', () => {
    expect(classifyFailure(new TypeError("Cannot read properties of undefined (reading 'price')"))).toBe('internal');
    expect(classifyFailure(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))).toBe('internal');
    expect(classifyFailure('weird')).toBe('internal');
    expect(classifyFailure(undefined)).toBe('internal');
  });

  it('calls a refused address not_allowed', () => {
    expect(classifyFailure(new EgressBlockedError('10.0.0.5', '10.0.0.5', 'private'))).toBe('not_allowed');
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
  const scrapeError = (message: string) => new ScrapeError(message, false);

  it('replaces status-echo errors with the plain message', () => {
    expect(storedFailureMessage('blocked', scrapeError('HTTP 403 from https://shop.example/p'))).toBe(plainFailureMessage('blocked'));
    expect(storedFailureMessage('captcha', scrapeError('Bot check / captcha page detected for u'))).toBe(plainFailureMessage('captcha'));
    expect(storedFailureMessage('listing_gone', scrapeError('HTTP 404 from u'))).toBe(plainFailureMessage('listing_gone'));
  });

  it('keeps the detail of our own scrape errors that carry more than a status', () => {
    const raw = 'Failed to load u: net::ERR_NAME_NOT_RESOLVED';
    expect(storedFailureMessage('network', scrapeError(raw))).toBe(raw);
    expect(storedFailureMessage('timeout', scrapeError('Scrape of u exceeded 60000ms hard timeout')))
      .toBe('Scrape of u exceeded 60000ms hard timeout');
    expect(storedFailureMessage('no_price', scrapeError('Could not extract price from u'))).toBe('Could not extract price from u');
  });

  it("never stores another library's or the runtime's text", () => {
    const bug = new TypeError("Cannot read properties of undefined (reading 'price') at /srv/app/x.js:1:2");
    expect(storedFailureMessage('internal', bug)).toBe(plainFailureMessage('internal'));
    expect(storedFailureMessage('network', new Error('connect ECONNREFUSED 203.0.113.9:443')))
      .toBe(plainFailureMessage('network'));
    expect(storedFailureMessage('timeout', new Error('page.waitForSelector: Timeout 20000ms exceeded')))
      .toBe(plainFailureMessage('timeout'));
    expect(storedFailureMessage('internal', 'weird')).toBe(plainFailureMessage('internal'));
  });

  it('a refused address reads as not allowed, whatever the error says', () => {
    const err = new EgressBlockedError('10.0.0.5', '10.0.0.5', 'private');
    expect(storedFailureMessage('not_allowed', err)).toBe("That address isn't allowed.");
    expect(plainFailureMessage('not_allowed')).toBe("That address isn't allowed.");
  });
});
