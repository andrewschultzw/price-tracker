import { describe, it, expect, beforeEach, vi } from 'vitest';

// The senders fetch through net/egress.ts (notifyFetch); these tests stub
// the global fetch, so route notifyFetch to it. egress has its own tests.
vi.mock('../net/egress.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../net/egress.js')>()),
  notifyFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));
import { sendDiscordPriceAlert, sendDiscordErrorAlert, testDiscordWebhook } from './discord.js';
import type { Tracker } from '../db/queries.js';
import { EgressBlockedError } from '../net/egress.js';

function makeTracker(overrides: Partial<Tracker> = {}): Tracker {
  return {
    id: 1,
    name: 'Test Product',
    url: 'https://example.com/product',
    threshold_price: 50,
    check_interval_minutes: 60,
    css_selector: null,
    last_price: 45,
    last_checked_at: '2026-04-08 12:00:00',
    last_error: null,
    consecutive_failures: 0,
    status: 'active',
    created_at: '2026-04-01 00:00:00',
    updated_at: '2026-04-08 12:00:00',
    user_id: 1,
    ...overrides,
  } as Tracker;
}

function mockFetch(status = 204, body = ''): ReturnType<typeof vi.fn> {
  const fn = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  });
  // @ts-expect-error — overwriting the global for the test
  globalThis.fetch = fn;
  return fn;
}

describe('sendDiscordPriceAlert', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('POSTs a Discord embed with price, threshold, and savings', async () => {
    const fetchMock = mockFetch();
    const tracker = makeTracker({ threshold_price: 60, name: 'Widget' });

    const ok = await sendDiscordPriceAlert(tracker, 45, 'https://discord.com/api/webhooks/abc');

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://discord.com/api/webhooks/abc');
    expect(options.method).toBe('POST');

    const body = JSON.parse(options.body as string);
    expect(body.embeds).toHaveLength(1);
    const embed = body.embeds[0];
    expect(embed.title).toBe('Price Drop Alert: Widget');
    expect(embed.url).toBe('https://example.com/product');

    // Fields: Current Price, Threshold, Savings
    const fieldsByName = Object.fromEntries(
      (embed.fields as { name: string; value: string }[]).map(f => [f.name, f.value]),
    );
    expect(fieldsByName['Current Price']).toBe('$45.00');
    expect(fieldsByName['Threshold']).toBe('$60.00');
    expect(fieldsByName['Savings']).toBe('$15.00');
  });

  it('returns false when tracker has no threshold', async () => {
    const fetchMock = mockFetch();
    const tracker = makeTracker({ threshold_price: null });

    const ok = await sendDiscordPriceAlert(tracker, 45, 'https://discord.com/api/webhooks/abc');

    expect(ok).toBe(false);
    // Must not even attempt the HTTP call
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns false when Discord returns a non-2xx', async () => {
    mockFetch(400, 'Bad Request');
    const ok = await sendDiscordPriceAlert(makeTracker(), 45, 'https://discord.com/api/webhooks/bad');
    expect(ok).toBe(false);
  });

  it('returns false when the fetch itself throws', async () => {
    // @ts-expect-error — overwriting the global for the test
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const ok = await sendDiscordPriceAlert(makeTracker(), 45, 'https://discord.com/api/webhooks/x');
    expect(ok).toBe(false);
  });

  it('renders without ai_commentary when aiCommentary is null', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', null);
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(JSON.stringify(body)).not.toContain('ai_commentary');
    expect(body.embeds[0].description).toBeUndefined();
  });

  it('appends aiCommentary to embed description when provided', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', '12-month low.');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(JSON.stringify(body)).toContain('12-month low.');
    expect(body.embeds[0].description).toBe('12-month low.');
  });

  it('renders HIGH confidence prefix and reasons line', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', null, {
      level: 'HIGH', reasons: ['12-month low', 'typically holds ~5 days'],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.embeds[0].title).toBe('🟢 STRONG BUY — Price Drop Alert: Test Product');
    expect(body.embeds[0].description).toBe('12-month low · typically holds ~5 days');
  });

  it('a held read: "Check the page" instead of the deal badge, and a Check first field on top', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', null, {
      level: 'HIGH', reasons: ['12-month low'],
    }, null, null, 'USD', true);
    const embed = JSON.parse(fetchSpy.mock.calls[0][1].body as string).embeds[0];
    expect(embed.title).toBe('Check the page — Price Drop Alert: Test Product');
    expect(embed.fields[0]).toEqual({
      name: 'Check first',
      value: "Check the page before you buy: this price was read from the whole page and is far from the store's usual listed price, so the page may no longer show this product.",
      inline: false,
    });
    expect(embed.fields[1].name).toBe('Current Price');
  });

  it('a held record low keeps its kind after the check-the-page prefix', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker({ threshold_price: null }), 30, 'https://example/wh', null, null, null,
      { tier: 'record_low', context: 'Lowest in 90 days' }, 'USD', true);
    const embed = JSON.parse(fetchSpy.mock.calls[0][1].body as string).embeds[0];
    expect(embed.title).toBe('Check the page — Record Low: Test Product');
  });

  it('renders MEDIUM confidence prefix', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', null, {
      level: 'MEDIUM', reasons: ['30-day low'],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.embeds[0].title).toBe('🟡 GOOD DEAL — Price Drop Alert: Test Product');
    expect(body.embeds[0].description).toBe('30-day low');
  });

  it('LOW confidence omits prefix but still renders reasons', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', null, {
      level: 'LOW', reasons: ['typically holds ~3 days'],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.embeds[0].title).toBe('Price Drop Alert: Test Product');
    expect(body.embeds[0].description).toBe('typically holds ~3 days');
  });

  it('confidence with empty reasons array still applies prefix only', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', null, {
      level: 'HIGH', reasons: [],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.embeds[0].title).toContain('🟢 STRONG BUY');
    expect(body.embeds[0].description).toBeUndefined();
  });

  it('null confidence renders identically to today (no prefix, no reasons)', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', null, null);
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.embeds[0].title).toBe('Price Drop Alert: Test Product');
    expect(body.embeds[0].description).toBeUndefined();
  });

  it('combines aiCommentary above reasons line', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 30, 'https://example/wh', 'Strong buy.', {
      level: 'HIGH', reasons: ['12-month low'],
    });
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    expect(body.embeds[0].description).toBe('Strong buy.\n12-month low');
  });

  it("tags Current Price with '(Warehouse)' when condition='warehouse'", async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 45, 'https://example/wh', null, null, 'warehouse');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    const fields = body.embeds[0].fields as { name: string; value: string }[];
    const priceField = fields.find(f => f.name === 'Current Price')!;
    expect(priceField.value).toBe('$45.00 (Warehouse)');
  });

  it("renders 'Refurbished' label for condition='refurb'", async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 45, 'https://example/wh', null, null, 'refurb');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    const priceField = (body.embeds[0].fields as { name: string; value: string }[]).find(f => f.name === 'Current Price')!;
    expect(priceField.value).toBe('$45.00 (Refurbished)');
  });

  it("renders no condition tag for condition='new' (regression)", async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 45, 'https://example/wh', null, null, 'new');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    const priceField = (body.embeds[0].fields as { name: string; value: string }[]).find(f => f.name === 'Current Price')!;
    expect(priceField.value).toBe('$45.00');
  });

  it('renders no condition tag when condition is undefined', async () => {
    const fetchSpy = mockFetch();
    await sendDiscordPriceAlert(makeTracker(), 45, 'https://example/wh');
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
    const priceField = (body.embeds[0].fields as { name: string; value: string }[]).find(f => f.name === 'Current Price')!;
    expect(priceField.value).toBe('$45.00');
  });
});

describe('sendDiscordErrorAlert', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('POSTs a Discord embed containing the error text', async () => {
    const fetchMock = mockFetch();
    const tracker = makeTracker({ consecutive_failures: 3, name: 'Broken Link' });

    const ok = await sendDiscordErrorAlert(tracker, 'ECONNRESET', 'https://discord.com/api/webhooks/abc', 'https://app.example/tracker/1');

    expect(ok).toBe(true);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    const embed = body.embeds[0];
    expect(embed.title).toBe("Can't check the price: Broken Link");
    expect(embed.description).toBe('ECONNRESET');
    // The item, where something can be done about it, before the store's page.
    expect((embed.fields as { value: string }[]).map(f => f.value)).toEqual(['https://app.example/tracker/1', tracker.url]);
  });

  it('truncates long error messages at 1024 chars', async () => {
    const fetchMock = mockFetch();
    const longError = 'x'.repeat(2000);
    await sendDiscordErrorAlert(makeTracker(), longError, 'https://discord.com/api/webhooks/abc', 'https://app.example/tracker/1');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.embeds[0].description.length).toBe(1024);
  });
});

describe('testDiscordWebhook', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('returns ok:true on 2xx', async () => {
    mockFetch(204);
    const result = await testDiscordWebhook('https://discord.com/api/webhooks/abc');
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it('returns ok:false with an error message on non-2xx', async () => {
    mockFetch(404, 'Unknown Webhook');
    const result = await testDiscordWebhook('https://discord.com/api/webhooks/abc');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('404');
    expect(result.error).toContain('Unknown Webhook');
  });

  it('returns ok:false with a generic message when the request fails (the detail is logged)', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 203.0.113.9:443')) as typeof globalThis.fetch;
    const result = await testDiscordWebhook('https://discord.com/api/webhooks/abc');
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Couldn't reach that address.");
  });

  it("says the address isn't allowed when the egress check refuses it", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(
      new EgressBlockedError('10.0.0.5', '10.0.0.5', 'private'),
    ) as typeof globalThis.fetch;
    const result = await testDiscordWebhook('https://hooks.example/abc');
    expect(result).toEqual({ ok: false, error: "That address isn't allowed." });
  });
});
