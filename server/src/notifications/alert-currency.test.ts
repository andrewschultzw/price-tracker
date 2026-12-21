import { describe, it, expect, beforeEach, vi } from 'vitest';

// The senders fetch through net/egress.ts (notifyFetch); these tests stub
// the global fetch, so route notifyFetch to it. egress has its own tests.
vi.mock('../net/egress.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../net/egress.js')>()),
  notifyFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));
import { sendDiscordPriceAlert } from './discord.js';
import { sendNtfyPriceAlert } from './ntfy.js';
import { sendGenericPriceAlert } from './webhook.js';
import { buildPriceAlertEmail, buildCombinedPriceAlertEmail, type CombinedAlertItem } from './email.js';
import { formatPriceWithCondition } from './condition-label.js';
import type { Tracker } from '../db/queries.js';

// Made-up products only: this repo is public.
function makeTracker(overrides: Partial<Tracker> = {}): Tracker {
  return {
    id: 1, name: 'Made-up kettle', url: 'https://www.amazon.co.uk/dp/B0MADEUP01', threshold_price: 50,
    check_interval_minutes: 60, css_selector: null, last_price: 55,
    last_checked_at: '2026-04-08 12:00:00', last_error: null,
    consecutive_failures: 0, status: 'active',
    created_at: '2026-04-01 00:00:00', updated_at: '2026-04-08 12:00:00',
    user_id: 1, ...overrides,
  } as Tracker;
}

function mockFetch(status = 200) {
  const fn = vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, text: async () => '' });
  // @ts-expect-error overriding global for tests
  globalThis.fetch = fn;
  return fn;
}

/** Everything a sender put on the wire: URL, headers and body. */
function sent(fn: ReturnType<typeof vi.fn>): string {
  const [url, init] = fn.mock.calls[0] as [string, RequestInit];
  return `${url} ${JSON.stringify(init.headers ?? {})} ${String(init.body)}`;
}

const low = { tier: 'all_time', context: 'Lowest price seen' };

beforeEach(() => { vi.restoreAllMocks(); });

describe('formatPriceWithCondition', () => {
  it('formats in the given currency, dollars by default', () => {
    expect(formatPriceWithCondition(41.5, 'new', 'GBP')).toBe('£41.50');
    expect(formatPriceWithCondition(41.5, 'warehouse', 'EUR')).toBe('€41.50 (Warehouse)');
    expect(formatPriceWithCondition(41.5, null)).toBe('$41.50');
  });
});

describe("price alerts state every amount in the store's currency", () => {
  it('Discord: price, target and savings in pounds; no dollar sign', async () => {
    const fetchMock = mockFetch(204);
    expect(await sendDiscordPriceAlert(makeTracker(), 41.5, 'https://discord.example/api/webhooks/1/x', null, null, null, null, 'GBP')).toBe(true);
    const wire = sent(fetchMock);
    expect(wire).toContain('£41.50');
    expect(wire).toContain('£50.00');
    expect(wire).toContain('£8.50');
    expect(wire).not.toContain('$');
  });

  it('ntfy: price in euros, a record low too; no dollar sign', async () => {
    const fetchMock = mockFetch(200);
    expect(await sendNtfyPriceAlert(makeTracker({ threshold_price: null }), 41.5, 'https://ntfy.example/topic', undefined, null, null, null, low, 'EUR')).toBe(true);
    const wire = sent(fetchMock);
    expect(wire).toContain('€41.50');
    expect(wire).not.toContain('$');
  });

  it('webhook: an additive currency field next to the plain numbers', async () => {
    const fetchMock = mockFetch(200);
    expect(await sendGenericPriceAlert(makeTracker(), 41.5, 'https://hooks.example/in', null, null, null, null, 'GBP')).toBe(true);
    const payload = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(payload.currency).toBe('GBP');
    expect(payload.current_price).toBe(41.5);
    expect(payload.savings).toBe(8.5);
  });

  it('webhook: dollars when no currency is passed (older callers)', async () => {
    const fetchMock = mockFetch(200);
    await sendGenericPriceAlert(makeTracker({ url: 'https://shop.example/p/1' }), 41.5, 'https://hooks.example/in');
    const payload = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(payload.currency).toBe('USD');
  });

  it('email: subject, text and HTML in pounds; no dollar sign', () => {
    const email = buildPriceAlertEmail(makeTracker(), 41.5, null, null, 'warehouse', null, 'GBP')!;
    expect(email.subject).toContain('£41.50 (Warehouse)');
    expect(email.text).toContain('£41.50');
    expect(email.text).toContain('£50.00');
    expect(email.html).toContain('£41.50');
    expect(`${email.subject}${email.text}${email.html}`).not.toContain('$');
  });

  it('email: dollars by default (a row queued before this change)', () => {
    const email = buildPriceAlertEmail(makeTracker({ url: 'https://shop.example/p/1' }), 41.5, null, null, null, null)!;
    expect(email.subject).toContain('$41.50');
  });
});

describe('combined email: each seller in its own currency', () => {
  const item = (o: Partial<CombinedAlertItem>): CombinedAlertItem => ({
    trackerId: 1, productName: 'Made-up kettle', url: 'https://www.amazon.co.uk/dp/B0MADEUP01',
    price: 41.5, oldPrice: 60, thresholdPrice: 50, confidence: null, aiCommentary: null,
    condition: null, low: null, ...o,
  });

  it('a pound seller and a euro seller each keep their sign, in text and HTML', () => {
    const email = buildCombinedPriceAlertEmail([
      item({ currency: 'GBP' }),
      item({ trackerId: 2, productName: 'Made-up toaster', url: 'https://www.amazon.de/dp/B0MADEUP02', price: 30, oldPrice: null, thresholdPrice: 35, currency: 'EUR' }),
    ]);
    expect(email.subject).toContain('£41.50');
    expect(email.subject).toContain('€30.00');
    expect(email.text).toContain('£41.50 (was £60.00)');
    expect(email.text).toContain('Target: £50.00');
    expect(email.text).toContain('Target: €35.00');
    expect(email.html).toContain('Target £50.00');
    expect(email.html).toContain('€30.00');
    expect(`${email.subject}${email.text}${email.html}`).not.toContain('$');
  });

  it('one product at two sites: the subject\'s "from" price in its currency', () => {
    const email = buildCombinedPriceAlertEmail([
      item({ currency: 'GBP' }),
      item({ url: 'https://www.amazon.co.uk/dp/B0MADEUP09', price: 45, currency: 'GBP' }),
    ]);
    expect(email.subject).toContain('from £41.50');
  });
});
