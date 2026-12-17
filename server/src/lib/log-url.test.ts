import { describe, it, expect } from 'vitest';
import { logUrl, redactUrls, UNPARSEABLE_URL, NOT_HTTP_URL } from './log-url.js';
import { createLogger } from '../logger.js';
import { httpErrorFor } from '../scraper/browser.js';

// Store URLs in logs: scheme, host and path only. Made-up shops and values.

describe('logUrl', () => {
  it.each([
    ['https://shop.example.test/p/widget?sess=S3ss10n&tag=aff-20#reviews', 'https://shop.example.test/p/widget'],
    ['https://pat:Hunter2@shop.example.test/p', 'https://shop.example.test/p'],
    ['http://shop.example.test:8080/p?x=1', 'http://shop.example.test:8080/p'],
    ['https://shop.example.test', 'https://shop.example.test/'],
    // A normalized tracker key has no scheme and keeps none.
    ['amazon.com/dp/b0example', 'amazon.com/dp/b0example'],
    ['shop.example.test/p/widget?color=red&size=m', 'shop.example.test/p/widget'],
    ['pat:Hunter2@shop.example.test/p', 'shop.example.test/p'],
  ])('%s → %s', (raw, logged) => {
    expect(logUrl(raw)).toBe(logged);
  });

  it('gives a fixed marker for text that is not a URL, or not http(s)', () => {
    expect(logUrl('not a url Hunter2')).toBe(UNPARSEABLE_URL);
    expect(logUrl('ftp://pat:Hunter2@files.example.test/x')).toBe(NOT_HTTP_URL);
  });

  it('leaves anything but a string alone', () => {
    expect(logUrl(undefined)).toBeUndefined();
    expect(logUrl(null)).toBeNull();
    expect(logUrl(42)).toBe(42);
  });
});

describe('redactUrls', () => {
  it('cuts every URL in a message, keeping the text around it', () => {
    const text = 'Failed to load https://shop.example.test/p?sess=S3ss10n: page.goto: Timeout 30000ms exceeded.\n'
      + 'Call log:\n  - navigating to "https://pat:Hunter2@shop.example.test/p?sess=S3ss10n", waiting until "load"';
    const out = redactUrls(text);
    expect(out).toBe('Failed to load https://shop.example.test/p: page.goto: Timeout 30000ms exceeded.\n'
      + 'Call log:\n  - navigating to "https://shop.example.test/p", waiting until "load"');
  });

  it.each([
    ['after a word character', 'at_https://shop.example.test/p?sess=S3ss10n', 'at_https://shop.example.test/p'],
    ['with one slash', 'see https:/shop.example.test/p?sess=S3ss10n', 'see https://shop.example.test/p'],
    ['with backslashes, in capitals', 'see HTTPS:\\\\shop.example.test\\p?sess=S3ss10n', 'see https://shop.example.test/p'],
    ['in parentheses, ending a sentence', '(https://shop.example.test/p?sess=S3ss10n).', '(https://shop.example.test/p).'],
    ['in single quotes', "loading 'https://shop.example.test/p?sess=S3ss10n'", "loading 'https://shop.example.test/p'"],
    ['with a quote in its password', "https://pat:p'Hunter2@shop.example.test/p", 'https://shop.example.test/p'],
    ['with a backtick in its query', 'https://shop.example.test/p?q=a`b&sess=S3ss10n', 'https://shop.example.test/p'],
  ])('finds a URL %s', (_label, text, out) => {
    expect(redactUrls(text)).toBe(out);
  });

  it('leaves text that only looks like a scheme alone', () => {
    expect(redactUrls('proxy=http:8080 refused')).toBe('proxy=http:8080 refused');
    expect(redactUrls('Expected https: or http:, got ftp:')).toBe('Expected https: or http:, got ftp:');
  });

  it('leaves text with no URL, and host-only text, unchanged', () => {
    expect(redactUrls('no response from shop.example.test in 30000ms')).toBe('no response from shop.example.test in 30000ms');
    expect(redactUrls('HTTP 503 from https://shop.example.test/p')).toBe('HTTP 503 from https://shop.example.test/p');
  });
});

describe('the logger', () => {
  function capture() {
    const lines: string[] = [];
    const logger = createLogger({ write: (line: string) => { lines.push(line); } });
    return { logger, text: () => lines.join('\n'), parsed: () => lines.map(l => JSON.parse(l)) };
  }

  const SECRETS = /S3ss10n|Hunter2|aff-20|reviews/;

  it('cuts url, sellerUrl and normalizedUrl fields', () => {
    const { logger, text, parsed } = capture();
    logger.info({ url: 'https://pat:Hunter2@shop.example.test/p?sess=S3ss10n', strategy: 'json-ld' }, 'Price extracted');
    logger.info({ sellerUrl: 'https://shop.example.test/p?tag=aff-20#reviews' }, 'Checking seller');
    logger.warn({ normalizedUrl: 'shop.example.test/p?sess=S3ss10n' }, 'Failed to create public_product_slug');
    expect(parsed().map(l => l.url ?? l.sellerUrl ?? l.normalizedUrl)).toEqual([
      'https://shop.example.test/p', 'https://shop.example.test/p', 'shop.example.test/p',
    ]);
    expect(text()).not.toMatch(SECRETS);
  });

  it('cuts URLs inside an error: its message, stack and cause', () => {
    const { logger, text, parsed } = capture();
    const err = new Error('Could not extract price from https://shop.example.test/p?sess=S3ss10n', {
      cause: new Error('navigating to "https://pat:Hunter2@shop.example.test/p?tag=aff-20"'),
    });
    logger.error({ err }, 'CSS selector extraction failed');
    expect(parsed()[0].err.message).toContain('https://shop.example.test/p');
    expect(text()).not.toMatch(SECRETS);
  });

  it('cuts URLs in an err that is a plain message, and in a top-level stack', () => {
    const { logger, text } = capture();
    const thrown = new Error('HTTP 500 from https://shop.example.test/p?sess=S3ss10n');
    logger.error({ err: thrown.message, stack: thrown.stack }, 'Seller price check failed');
    logger.warn({ url: 'https://shop.example.test/p?tag=aff-20', err: 'Failed to load https://pat:Hunter2@shop.example.test/p' }, 'Retrying scrape');
    expect(text()).toContain('HTTP 500 from https://shop.example.test/p');
    expect(text()).not.toMatch(SECRETS);
  });

  it('gives a message-less error line its cut message, not the raw one, and leaves written messages alone', () => {
    const { logger, parsed } = capture();
    const err = new Error('HTTP 500 from https://shop.example.test/p?sess=S3ss10n');
    logger.error(err);
    logger.error({ err });
    logger.info('Open http://app.example.test/setup?token=0123abcd to finish setting up');
    const lines = parsed();
    expect(lines[0].msg).toBe('HTTP 500 from https://shop.example.test/p');
    expect(lines[1].msg).toBe('HTTP 500 from https://shop.example.test/p');
    expect(lines[2].msg).toBe('Open http://app.example.test/setup?token=0123abcd to finish setting up');
    expect(JSON.stringify(lines.slice(0, 2))).not.toMatch(SECRETS);
  });

  it('also covers an explicit undefined message and a plain-object err, and never throws', () => {
    const { logger, parsed } = capture();
    const err = new Error('HTTP 500 from https://shop.example.test/p?sess=S3ss10n');
    logger.error({ err }, undefined);
    logger.error({ err: { message: 'Failed to load https://shop.example.test/p?tag=aff-20' } });
    const odd = Object.assign(new Error('x'), { message: 42 as unknown as string });
    expect(() => logger.error(odd)).not.toThrow();
    expect(() => logger.error({ err: null })).not.toThrow();
    const lines = parsed();
    expect(lines[0].msg).toBe('HTTP 500 from https://shop.example.test/p');
    expect(lines[1].msg).toBe('Failed to load https://shop.example.test/p');
    expect(JSON.stringify(lines)).not.toMatch(SECRETS);
  });

  it('a stored URL with raw spaces, quotes or a spaced password is cut whole once a scrape error quotes it', () => {
    const { logger, text } = capture();
    for (const raw of [
      'https://shop.example.test/p?q=a b&sess=S3ss10n',
      "https://shop.example.test/p?q=it's&sess=S3ss10n",
      'https://shop.example.test/p?q=<x>&sess=S3ss10n',
      'https://shop.example.test/p?q=a"b`c&sess=S3ss10n',
      "https://pat:p'w Hunter2@shop.example.test/p",
      'https://pat:pa ss Hunter2@shop.example.test/p?sess=S3ss10n',
      'HTTPS:\\\\shop.example.test\\p?sess=S3ss10n',
    ]) {
      const err = httpErrorFor(raw, 503, {})!;
      logger.error({ err: err.message }, 'Seller price check failed');
      logger.error({ err }, 'Seller price check failed');
    }
    expect(text()).toContain('HTTP 503 from https://shop.example.test/p');
    expect(text()).not.toMatch(/S3ss10n|Hunter2|pa ss|pa%20ss/);
  });

  it('cuts a URL object held by an error', () => {
    const { logger, text } = capture();
    const err = Object.assign(new Error('blocked'), { target: new URL('https://pat:Hunter2@shop.example.test/p?sess=S3ss10n') });
    logger.error({ err }, 'egress');
    expect(text()).toContain('https://shop.example.test/p');
    expect(text()).not.toMatch(SECRETS);
  });
});
