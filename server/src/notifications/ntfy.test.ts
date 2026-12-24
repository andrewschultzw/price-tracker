import { describe, it, expect, beforeEach, vi } from 'vitest';

// The senders fetch through net/egress.ts (notifyFetch); these tests stub
// the global fetch, so route notifyFetch to it. egress has its own tests.
vi.mock('../net/egress.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../net/egress.js')>()),
  notifyFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));
import { sendNtfyErrorAlert, sendNtfyPriceAlert } from './ntfy.js';
import type { Tracker } from '../db/queries.js';

function makeTracker(overrides: Partial<Tracker> = {}): Tracker {
  return {
    id: 1, name: 'Test', url: 'https://example.com/p', threshold_price: 50,
    check_interval_minutes: 60, css_selector: null, last_price: 45,
    last_checked_at: '2026-04-08 12:00:00', last_error: null,
    consecutive_failures: 0, status: 'active',
    created_at: '2026-04-01 00:00:00', updated_at: '2026-04-08 12:00:00',
    user_id: 1, ...overrides,
  } as Tracker;
}

function mockFetch(status = 200, body = '') {
  const fn = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300, status, text: async () => body,
  });
  // @ts-expect-error overriding global for tests
  globalThis.fetch = fn;
  return fn;
}

describe('sendNtfyPriceAlert', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('renders without aiCommentary when null', async () => {
    const fetchSpy = mockFetch();
    const ok = await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null);
    expect(ok).toBe(true);
    const body = fetchSpy.mock.calls[0][1].body as string;
    expect(body).not.toContain('12-month low');
  });

  it('appends aiCommentary to the body when provided', async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, '12-month low.');
    const body = fetchSpy.mock.calls[0][1].body as string;
    expect(body).toContain('12-month low.');
  });

  it('HIGH confidence prefixes title with [STRONG] and appends reasons', async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, {
      level: 'HIGH', reasons: ['12-month low', 'typically holds ~5 days'],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.title).toBe('[STRONG] Price Drop: Test');
    expect(body.message).toContain('12-month low · typically holds ~5 days');
  });

  it('a held read: [CHECK] instead of the deal badge, and the check-the-page line first', async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, {
      level: 'HIGH', reasons: ['12-month low'],
    }, null, null, 'USD', true);
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.title).toBe('[CHECK] Price Drop: Test');
    expect(body.message.split('\n\n')[0]).toBe(
      "Check the page before you buy: this price was read from the whole page and is far from the store's usual listed price, so the page may no longer show this product.",
    );
    expect(body.message).toContain('12-month low');
  });

  it('MEDIUM confidence prefixes title with [GOOD]', async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, {
      level: 'MEDIUM', reasons: ['30-day low'],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.title).toBe('[GOOD] Price Drop: Test');
    expect(body.message).toContain('30-day low');
  });

  it('LOW confidence omits title prefix but renders reasons', async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, {
      level: 'LOW', reasons: ['typically holds ~3 days'],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.title).toBe('Price Drop: Test');
    expect(body.message).toContain('typically holds ~3 days');
  });

  it('null confidence preserves today\'s rendering', async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, null);
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.title).toBe('Price Drop: Test');
    expect(body.message).not.toContain('STRONG');
  });

  it("tags the price with '(Warehouse)' when condition='warehouse'", async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, null, 'warehouse');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.message).toContain('Now $30.00 (Warehouse)');
  });

  it("tags the price with '(Open Box)' when condition='open_box'", async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, null, 'open_box');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.message).toContain('Now $30.00 (Open Box)');
  });

  it("renders no condition tag for condition='new' (regression)", async () => {
    const fetchSpy = mockFetch();
    await sendNtfyPriceAlert(makeTracker(), 30, 'https://ntfy.example/topic', undefined, null, null, 'new');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.message).toContain('Now $30.00 ');
    expect(body.message).not.toContain('(New)');
    expect(body.message).not.toContain('(Warehouse)');
  });
});

describe('sendNtfyErrorAlert', () => {
  it('says what happened, in those words only', async () => {
    const fetchMock = mockFetch();
    await sendNtfyErrorAlert(makeTracker({ consecutive_failures: 3 }), 'This page is gone from the store.', 'https://ntfy.example/made-up', 'https://app.example/tracker/1');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      title: "Can't check the price: Test", message: 'This page is gone from the store.', click: 'https://app.example/tracker/1',
    });
  });
});
