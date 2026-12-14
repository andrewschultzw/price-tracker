import { describe, it, expect, vi, afterEach } from 'vitest';
import { withTimeout, TimeoutError, isBotCheckPage, httpErrorFor } from './browser.js';
import { classifyFailure, plainFailureMessage } from './failure-kind.js';

describe('httpErrorFor: status → kind', () => {
  const U = 'https://shop.example/products/widget';
  const CF = { server: 'cloudflare' };
  const challengeBody = '<html><head><title>Just a moment...</title></head><body></body></html>';

  it('below 400 is not an error', () => {
    expect(httpErrorFor(U, 200, {})).toBeNull();
    expect(httpErrorFor(U, 304, {})).toBeNull();
  });

  it.each([
    [403, {}, 'blocked', false],
    [429, {}, 'blocked', false],
    [404, {}, 'listing_gone', false],
    [410, {}, 'listing_gone', false],
    [400, {}, 'network', false],
    [500, {}, 'network', true],
    [503, {}, 'network', true],
  ])('HTTP %i (no challenge) → %s, retryable=%s', (status, headers, kind, retryable) => {
    const err = httpErrorFor(U, status, headers)!;
    expect(classifyFailure(err)).toBe(kind);
    expect(err.retryable).toBe(retryable);
  });

  it('Akamai / cf-mitigated 403 is a retailer block the scheduler parks', () => {
    const akamai = httpErrorFor(U, 403, { server: 'AkamaiGHost' })!;
    expect(akamai.retailerBlocked).toBe(true);
    expect(classifyFailure(akamai)).toBe('blocked');
    const cf = httpErrorFor(U, 403, { ...CF, 'cf-mitigated': 'challenge' })!;
    expect(cf.retailerBlocked).toBe(true);
  });

  it('a Cloudflare 503 JS challenge reads as blocked, not as an outage', () => {
    const err = httpErrorFor(U, 503, CF, challengeBody)!;
    expect(classifyFailure(err)).toBe('captcha');
    expect(plainFailureMessage(classifyFailure(err))).toBe(plainFailureMessage('blocked'));
    expect(err.retryable).toBe(true); // 5xx keeps its retry
  });

  it('cf-mitigated on a 5xx is a challenge even without reading the body', () => {
    expect(classifyFailure(httpErrorFor(U, 503, { ...CF, 'cf-mitigated': 'challenge' })!)).toBe('captcha');
  });

  it('a plain Cloudflare 503 outage page stays network', () => {
    const outage = '<html><head><title>shop.example | 503: Service temporarily unavailable</title></head></html>';
    expect(classifyFailure(httpErrorFor(U, 503, CF, outage)!)).toBe('network');
  });

  it('a short 404 body on a known retailer is still gone, not a bot check', () => {
    // isBotCheckPage's short-page heuristic must not apply to error bodies.
    expect(classifyFailure(httpErrorFor('https://www.amazon.com/dp/X', 404, CF, '<html>Not found</html>')!))
      .toBe('listing_gone');
  });
});

describe('isBotCheckPage: Cloudflare challenge pages', () => {
  const pad = '<p>filler</p>'.repeat(400); // past the short-page heuristic

  it('flags the "Just a moment..." interstitial', () => {
    const html = `<html><head><title>Just a moment...</title></head><body>${pad}</body></html>`;
    expect(isBotCheckPage(html, 'https://shop.example/products/widget')).toBe(true);
  });

  it('flags the "Attention Required! | Cloudflare" block page', () => {
    const html = `<html><head><title>Attention Required! | Cloudflare</title></head><body>${pad}</body></html>`;
    expect(isBotCheckPage(html, 'https://shop.example/products/widget')).toBe(true);
  });

  it('flags a page that loads the Cloudflare challenge orchestrator', () => {
    const html = `<html><head><title>shop.example</title>
      <script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=abc"></script></head><body>${pad}</body></html>`;
    expect(isBotCheckPage(html, 'https://shop.example/products/widget')).toBe(true);
  });

  it('flags a page carrying the challenge solver config', () => {
    const html = `<html><head><title>shop.example</title>
      <script>(function(){window._cf_chl_opt={cvId: '3'};})();</script></head><body>${pad}</body></html>`;
    expect(isBotCheckPage(html, 'https://shop.example/products/widget')).toBe(true);
  });

  it('does not flag an ordinary page with Cloudflare\'s injected JS-detection script', () => {
    const html = `<html><head><title>Widget | Shop</title></head><body>${pad}
      <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>`;
    expect(isBotCheckPage(html, 'https://shop.example/products/widget')).toBe(false);
  });

  it('does not flag a product whose name merely contains the words', () => {
    const html = `<html><head><title>Just a Moment Coffee Mug | Shop</title></head><body>${pad}</body></html>`;
    expect(isBotCheckPage(html, 'https://shop.example/products/mug')).toBe(false);
  });

  it('does not flag an ordinary Cloudflare-fronted page (beacon, email-protection paths)', () => {
    const html = `<html><head><title>Widget | Shop</title>
      <script src="/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js"></script></head><body>${pad}</body></html>`;
    expect(isBotCheckPage(html, 'https://shop.example/products/widget')).toBe(false);
  });
});

describe('withTimeout', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves with the value when the promise settles in time', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1000, 'x')).resolves.toBe('ok');
  });

  it('propagates the underlying rejection when the promise rejects first', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'x')).rejects.toThrow('boom');
  });

  it('rejects with TimeoutError when the promise exceeds the deadline', async () => {
    vi.useFakeTimers();
    const never = new Promise<string>(() => {}); // never settles
    const p = withTimeout(never, 5000, 'scrape');
    const assertion = expect(p).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
  });

  it('TimeoutError message includes the label and duration', async () => {
    vi.useFakeTimers();
    const p = withTimeout(new Promise<void>(() => {}), 250, 'context.close');
    const assertion = expect(p).rejects.toThrow('context.close timed out after 250ms');
    await vi.advanceTimersByTimeAsync(250);
    await assertion;
  });
});
