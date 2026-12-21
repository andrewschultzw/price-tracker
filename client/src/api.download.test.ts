import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { dispositionFilename, downloadPriceHistory, SessionExpiredError, type HttpError } from './api';

// A fake server: every call is answered by `route`, and each path is recorded.
let paths: string[];
let route: (path: string) => Response | Promise<Response>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const csv = (filename: string | null) =>
  new Response('recorded_at,price\n2026-01-01,9.99\n', {
    status: 200,
    headers: filename
      ? { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="${filename}"` }
      : { 'Content-Type': 'text/csv' },
  });

const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
const START = 'http://localhost:3000/';

// What the page handed the browser to save.
let saved: Array<{ name: string; href: string }>;
let revoked: string[];
let made: Blob[];

beforeEach(() => {
  paths = [];
  saved = [];
  revoked = [];
  made = [];
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: { href: START } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = String(url).replace(/^\/api/, '');
    paths.push(path);
    return route(path);
  }));
  // jsdom has no object URLs and cannot download: record both instead.
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true, writable: true,
    value: (blob: Blob) => { made.push(blob); return `blob:made-up/${made.length}`; },
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true, writable: true,
    value: (href: string) => { revoked.push(href); },
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, href: this.getAttribute('href') ?? '' });
  });
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
  Object.defineProperty(window, 'location', realLocation);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('downloadPriceHistory', () => {
  it('saves the file under the name the server gives, then frees the object URL', async () => {
    route = () => csv('made-up-widget-prices.csv');
    await downloadPriceHistory(7, 'csv');

    expect(paths).toEqual(['/trackers/7/export?format=csv']);
    expect(saved).toEqual([{ name: 'made-up-widget-prices.csv', href: 'blob:made-up/1' }]);
    expect(await made[0].text()).toContain('2026-01-01,9.99');
    // The link is gone from the page once clicked.
    expect(document.querySelector('a[download]')).toBeNull();

    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(revoked).toEqual(['blob:made-up/1']);
  });

  it("prefers the header's filename* (UTF-8, percent-encoded) over its plain filename", async () => {
    route = () => new Response('a,b\n', {
      status: 200,
      headers: { 'Content-Disposition': `attachment; filename="caf-prices.csv"; filename*=UTF-8''caf%C3%A9-prices.csv` },
    });
    await downloadPriceHistory(7, 'csv');
    expect(saved.map(s => s.name)).toEqual(['café-prices.csv']);
  });

  it('falls back to a name of its own when the server gives none', async () => {
    route = () => csv(null);
    await downloadPriceHistory(12, 'json');
    expect(paths).toEqual(['/trackers/12/export?format=json']);
    expect(saved.map(s => s.name)).toEqual(['price-history-12.json']);
  });

  it('renews an expired session and retries, instead of saving the 401', async () => {
    let renewed = false;
    route = path => {
      if (path === '/auth/refresh') { renewed = true; return json(200, { success: true }); }
      return renewed ? csv('made-up.csv') : json(401, { error: 'Invalid or expired token' });
    };
    await downloadPriceHistory(7, 'csv');

    expect(paths).toEqual(['/trackers/7/export?format=csv', '/auth/refresh', '/trackers/7/export?format=csv']);
    expect(saved.map(s => s.name)).toEqual(['made-up.csv']);
    expect(window.location.href).toBe(START);
  });

  it('sends the user to sign in, and saves nothing, when the renewal is refused', async () => {
    route = path => (path === '/auth/refresh' ? json(401, { error: 'no' }) : json(401, { error: 'expired' }));
    // Its own kind of error, so the page shows no failure on its way out.
    await expect(downloadPriceHistory(7, 'csv')).rejects.toBeInstanceOf(SessionExpiredError);
    expect(saved).toEqual([]);
    expect(window.location.href).not.toBe(START);
  });

  it('throws the HTTP failure, and saves nothing, when the export itself fails', async () => {
    route = () => json(404, { error: 'Tracker not found' });
    const err = await downloadPriceHistory(7, 'csv').catch(e => e as HttpError);
    expect(err).toBeInstanceOf(Error);
    expect((err as HttpError).status).toBe(404);
    expect(saved).toEqual([]);
    expect(made).toEqual([]);
  });
});

describe('dispositionFilename', () => {
  it.each([
    [`attachment; filename="plain.csv"`, 'plain.csv'],
    [`attachment; filename=bare.csv`, 'bare.csv'],
    [`attachment; filename*=UTF-8''%E2%82%AC-prices.json`, '€-prices.json'],
    [`attachment; FILENAME*=utf-8''upper.csv; filename="other.csv"`, 'upper.csv'],
    [`attachment`, null],
    [null, null],
  ])('%s gives %s', (header, name) => {
    expect(dispositionFilename(header)).toBe(name);
  });

  it('a filename* that is not valid percent-encoding falls back to the plain name', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(dispositionFilename(`attachment; filename*=UTF-8''bad%E2.csv; filename="good.csv"`)).toBe('good.csv');
  });
});
