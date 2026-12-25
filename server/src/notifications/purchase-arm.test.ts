import { describe, it, expect, vi, beforeEach } from 'vitest';

// The senders fetch through net/egress.ts (notifyFetch); these tests stub
// the global fetch, so route notifyFetch to it. egress has its own tests.
vi.mock('../net/egress.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../net/egress.js')>()),
  notifyFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));
import { purchaseArmContent } from './purchase-arm.js';
import { sendDiscordPurchaseArm } from './discord.js';
import { sendNtfyPurchaseArm } from './ntfy.js';
import { sendGenericPurchaseArm } from './webhook.js';

describe('purchaseArmContent', () => {
  it('builds title + body with price, threshold, and buy link', () => {
    const { title, body } = purchaseArmContent('LG 27" Monitor', 219.99, 250, 'https://prices.example/buy/tok');
    expect(title).toContain('LG 27" Monitor');
    expect(body).toContain('$219.99');
    expect(body).toContain('$250.00');
    expect(body).toContain('https://prices.example/buy/tok');
    expect(body).toContain('Buy it yourself on Amazon');
  });
});

describe('the buying alert says who buys: the user, on Amazon', () => {
  it('in Discord and ntfy', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    // @ts-expect-error overriding global for tests
    globalThis.fetch = fetchSpy;
    const buyUrl = 'https://prices.example/buy/abc123';
    await sendDiscordPurchaseArm('Gaming Chair', 179.99, 200, buyUrl, 'https://hooks.example/d', 1);
    await sendNtfyPurchaseArm('Gaming Chair', 179.99, 200, buyUrl, 'https://ntfy.example/topic', undefined, 1);
    const [discord, ntfy] = fetchSpy.mock.calls.map(c => JSON.parse(c[1].body as string));
    expect(discord.embeds[0].fields).toEqual([{ name: 'Next', value: `[Buy it yourself on Amazon →](${buyUrl})` }]);
    expect(ntfy.message).toMatch(/your target \$200\.00\)\. Tap to buy it yourself on Amazon\.$/);
  });
});

describe('sendGenericPurchaseArm — payload shape', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('POSTs event=purchase_arm with buy_url and price to the webhook URL', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    // @ts-expect-error overriding global for tests
    globalThis.fetch = fetchSpy;

    const { body: canonicalBody } = purchaseArmContent('Gaming Chair', 179.99, 200, 'https://prices.example/buy/abc123');
    const result = await sendGenericPurchaseArm(
      'Gaming Chair', 179.99, 200, 'https://prices.example/buy/abc123',
      'https://hooks.example/purchase', canonicalBody, 1,
    );

    expect(result).toBe(true);
    expect(fetchSpy).toHaveBeenCalledOnce();

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://hooks.example/purchase');
    const payload = JSON.parse(init.body as string);
    expect(payload.event).toBe('purchase_arm');
    expect(payload.buy_url).toBe('https://prices.example/buy/abc123');
    expect(payload.price).toBe(179.99);
    expect(payload.threshold).toBe(200);
    expect(payload.tracker).toBe('Gaming Chair');
    expect(payload.body).toContain('$179.99');
  });

  it('returns false and does not throw when the webhook returns a non-2xx status', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'server error' });
    // @ts-expect-error overriding global for tests
    globalThis.fetch = fetchSpy;

    const result = await sendGenericPurchaseArm(
      'Gaming Chair', 179.99, 200, 'https://prices.example/buy/abc123',
      'https://hooks.example/purchase', 'body text', 1,
    );
    expect(result).toBe(false);
  });
});
