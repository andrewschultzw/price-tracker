import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// The real extractor and scheduler run; only the page fetch and the alert
// sender are mocked.
vi.mock('../scraper/browser.js', () => ({
  fetchPageContent: vi.fn(),
}));
vi.mock('../scraper/shopify.js', () => ({
  tryShopifyProduct: vi.fn().mockResolvedValue(null),
}));
vi.mock('../ai/client.js', async importOriginal => {
  const real = await importOriginal<typeof import('../ai/client.js')>();
  return { ...real, callClaude: vi.fn(), callClaudeJson: vi.fn() };
});
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
  sendDiscordPurchaseArm: vi.fn().mockResolvedValue(true),
}));
// The other channels' price alerts, for the test that every channel hears a read was held.
vi.mock('../notifications/ntfy.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../notifications/ntfy.js')>()),
  sendNtfyPriceAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/webhook.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../notifications/webhook.js')>()),
  sendGenericPriceAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/web-push.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../notifications/web-push.js')>()),
  sendWebPushPriceAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/email-outbox.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../notifications/email-outbox.js')>()),
  enqueueEmailAlert: vi.fn().mockReturnValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  createTracker, setSetting, getTrackerUrlById, getStatsForNormalizedUrl, getDailyMinHistoryForNormalizedUrl,
  getCommunityDealFeed, getDailyMinHistoryForTracker, hasDeterministicPriceForSeller,
} from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { fetchPageContent } from '../scraper/browser.js';
import { callClaudeJson } from '../ai/client.js';
import { sendDiscordPriceAlert, sendDiscordPurchaseArm } from '../notifications/discord.js';
import { sendNtfyPriceAlert } from '../notifications/ntfy.js';
import { sendGenericPriceAlert } from '../notifications/webhook.js';
import { sendWebPushPriceAlert } from '../notifications/web-push.js';
import { enqueueEmailAlert } from '../notifications/email-outbox.js';
import { upsertWebPushSubscription } from '../db/queries.js';
import { logger } from '../logger.js';

/**
 * A page-wide read (css-patterns, regex) that moves a seller more than 50%
 * either way from its newest structured price is held off public surfaces:
 * the store page that no longer shows the product, with no JSON-LD to say
 * so. Made-up users, stores and products only: this repo is public.
 */

const STORE_URL = 'https://shop.example/products/made-up-widget';
const STORE_KEY = 'shop.example/products/made-up-widget';

/** The product page: its JSON-LD offer has this price. */
function productHtml(price: string): string {
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: 'Made-up Widget',
    offers: { '@type': 'Offer', price, priceCurrency: 'USD', availability: 'https://schema.org/InStock' },
  };
  return `<html><head><title>Made-up Widget</title><script type="application/ld+json">${JSON.stringify(ld)}</script></head>`
    + '<body><h1>Made-up Widget</h1></body></html>';
}

/** A "no longer available" page with no structured data: css-patterns reads another product's price. */
function goneHtml(price: string): string {
  return '<html><head><title>Sorry, this item is no longer available</title></head><body>'
    + '<h1>Sorry, this item is no longer available</h1>'
    + `<p>You may also like</p><div class="product-price">$${price}</div></body></html>`;
}

/** The same kind of page, where only the page-wide regex finds a price. */
function goneTextHtml(price: string): string {
  return '<html><head><title>Sorry, this item is no longer available</title></head><body>'
    + `<h1>Sorry, this item is no longer available</h1><p>Customers also bought a gadget for $${price} today</p></body></html>`;
}

let pageHtml = '';
let owner: number;
let tracker: number;
let seller: number;

function seedOptedInUser(email: string): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
  setSetting('share_in_deal_feed', 'true', id);
  setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/fake', id);
  setSetting('discord_cooldown_hours', '0', id);
  return id;
}

async function readAt(html: string): Promise<void> {
  pageHtml = html;
  await checkTrackerUrl(seller);
}

const sources = (): (string | null)[] =>
  (getDb().prepare('SELECT source FROM price_history WHERE tracker_url_id = ? ORDER BY id').all(seller) as { source: string | null }[])
    .map(r => r.source);
const alertSources = (): (string | null)[] =>
  (getDb().prepare('SELECT source FROM notifications WHERE tracker_url_id = ? ORDER BY id').all(seller) as { source: string | null }[])
    .map(r => r.source);
const publicHistory = (): number[] => getDailyMinHistoryForNormalizedUrl(STORE_KEY).map(r => r.price);
const dealPrices = (): number[] => getCommunityDealFeed().filter(d => d.normalized_url === STORE_KEY).map(d => d.current_price);
const pageTitle = (): string | null =>
  (getDb().prepare('SELECT product_title FROM public_product_slugs WHERE normalized_url = ?').get(STORE_KEY) as { product_title: string | null }).product_title;
const holdLogs = () => vi.mocked(logger.info).mock.calls.filter(c => typeof c[1] === 'string' && c[1].startsWith('page_wide_read_held'));

describe('a page-wide read far from the seller\'s structured price is held off public surfaces', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(logger, 'info');
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    vi.mocked(fetchPageContent).mockImplementation(async (url: string) => ({ html: pageHtml, finalUrl: url, readOnUrl: url }));

    owner = seedOptedInUser('widget-fan@example.test');
    tracker = createTracker({ name: 'Widget', url: STORE_URL, user_id: owner, threshold_price: 20 }).id;
    seller = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(tracker) as { id: number }).id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _setDbForTesting(null);
    resetCrypto();
  });

  /** The usual start: the store page read at 30 from its own JSON-LD, titled by it. */
  async function structuredAt30(): Promise<void> {
    await readAt(productHtml('30.00'));
    expect(sources()).toEqual(['json-ld']);
    expect(pageTitle()).toBe('Made-up Widget');
  }

  /** The public page shows only the structured read at 30. */
  function expectPublicAt30(): void {
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_ever_price: 30, sample_count: 1 });
    // The only seller's current price is held, so the page has none.
    expect(getStatsForNormalizedUrl(STORE_KEY).lowest_current_price).toBeNull();
    expect(publicHistory()).toEqual([30]);
    expect(dealPrices()).toEqual([]);
    expect(pageTitle()).toBe('Made-up Widget');
  }

  it('a stable soft-404 stays private across three checks, and its owner still sees and is alerted on it', async () => {
    await structuredAt30();

    for (let i = 0; i < 3; i++) await readAt(goneHtml('5.00'));

    expect(sources()).toEqual(['json-ld', 'css-patterns-held', 'css-patterns-held', 'css-patterns-held']);
    expect(getTrackerUrlById(seller)).toMatchObject({ last_price: 5, last_source: 'css-patterns-held' });
    expectPublicAt30();
    // The owner's own history has every read, and the alert (held once by
    // the plausibility guard, then confirmed) went out, recorded as held.
    expect(getDailyMinHistoryForTracker(tracker).map(r => r.price)).toEqual([5]);
    expect(alertSources().length).toBeGreaterThan(0);
    expect(new Set(alertSources())).toEqual(new Set(['css-patterns-held']));
    // Each hold is logged with the seller, strategy and ratio, and no URL.
    expect(holdLogs()).toHaveLength(3);
    for (const [fields] of holdLogs()) {
      expect(fields).toEqual({ trackerId: tracker, trackerUrlId: seller, strategy: 'css-patterns', ratio: 0.167, priceCents: 500, baselineCents: 3000, baselineAt: expect.any(String) });
      expect(JSON.stringify(fields)).not.toContain('example');
    }
  });

  it("every channel's alert from a held read is marked held; from a plain read, none is", async () => {
    for (const channel of ['ntfy', 'webhook', 'email', 'web_push']) setSetting(`${channel}_cooldown_hours`, '0', owner);
    setSetting('ntfy_url', 'https://ntfy.example.test/made-up-topic', owner);
    setSetting('generic_webhook_url', 'https://hooks.example.test/made-up', owner);
    setSetting('email_recipient', 'widget-fan@example.test', owner);
    upsertWebPushSubscription({ user_id: owner, endpoint: 'https://push.example.test/E1', p256dh_key: 'P', auth_key: 'A', device_label: null, user_agent: null });
    // The held flag each channel was given, per alert.
    const heldFlags = () => ({
      discord: vi.mocked(sendDiscordPriceAlert).mock.calls.map(c => c[8]),
      ntfy: vi.mocked(sendNtfyPriceAlert).mock.calls.map(c => c[9]),
      webhook: vi.mocked(sendGenericPriceAlert).mock.calls.map(c => c[8]),
      email: vi.mocked(enqueueEmailAlert).mock.calls.map(c => c[0].held),
      web_push: vi.mocked(sendWebPushPriceAlert).mock.calls.map(c => c[8]),
    });

    await structuredAt30();
    for (let i = 0; i < 3; i++) await readAt(goneHtml('5.00'));
    const held = heldFlags();
    expect(held.discord.length).toBeGreaterThan(0);
    for (const flags of Object.values(held)) expect(flags).toEqual(held.discord.map(() => true));

    vi.clearAllMocks();
    await readAt(productHtml('15.00')); // structured: a new baseline, not held
    expect(sources().at(-1)).toBe('json-ld');
    expect(heldFlags()).toEqual({ discord: [false], ntfy: [false], webhook: [false], email: [false], web_push: [false] });
  });

  it('an alert the plausibility guard confirms on a second suspicious read is recorded as held, and stays off Deals', async () => {
    // Enough history at 30 for the guard's median, then a stable soft-404 at 5:
    // the first read is held for confirmation, the second fires the alert.
    for (let i = 0; i < 4; i++) await readAt(productHtml('30.00'));
    expect(pageTitle()).toBe('Made-up Widget'); // titled, so Deals could list it

    await readAt(goneHtml('5.00'));
    await readAt(goneHtml('5.00'));

    const guardLogs = vi.mocked(logger.info).mock.calls.map(c => c[1])
      .filter((m): m is string => typeof m === 'string' && (m.startsWith('Suspicious price') || m.startsWith('Confirmation matched')));
    expect(guardLogs).toEqual(['Suspicious price detected, awaiting confirmation', 'Confirmation matched, firing alert']);
    expect(alertSources()).toEqual(['css-patterns-held']);
    expect(dealPrices()).toEqual([]);
  });

  describe('buy-on-trigger', () => {
    const AMAZON_URL = 'https://www.amazon.com/dp/B0FAKE0001';
    /** An Amazon page whose buy box shows this price, read by css-patterns. */
    const buyBoxHtml = (price: string) =>
      '<html><head><title>Amazon.com: Made-up Widget</title></head><body>'
      + `<span id="apex-pricetopay-accessibility-label" class="aok-offscreen"> $${price} </span></body></html>`;
    const intents = () => getDb().prepare('SELECT status, price_at_arm FROM purchase_intents').all();
    const armLogs = () => vi.mocked(logger.info).mock.calls.filter(c => c[1] === 'purchase_armed');

    /** An armed Amazon tracker with this buy limit, returned as its seller id. */
    function armedAmazonSeller(limit = 20): number {
      const t = createTracker({ name: 'Widget', url: AMAZON_URL, user_id: owner, threshold_price: limit }).id;
      getDb().prepare('UPDATE trackers SET buy_armed = 1 WHERE id = ?').run(t);
      return (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t) as { id: number }).id;
    }

    it("a held read at or below the buy limit doesn't arm a purchase; its owner is still alerted", async () => {
      seller = armedAmazonSeller();
      for (let i = 0; i < 4; i++) await readAt(productHtml('30.00'));

      await readAt(buyBoxHtml('5.00'));
      await readAt(buyBoxHtml('5.00'));

      expect(sources().slice(-2)).toEqual(['css-patterns-held', 'css-patterns-held']);
      expect(intents()).toEqual([]);
      expect(armLogs()).toEqual([]);
      expect(alertSources()).toEqual(['css-patterns-held']);
    });

    // The same on each of the guard's other alert paths, and on a restock.
    it("doesn't arm on a held read the plausibility guard finds ordinary", async () => {
      seller = armedAmazonSeller(15);
      await readAt(productHtml('30.00'));
      for (let i = 0; i < 4; i++) await readAt(buyBoxHtml('16.00')); // in the band, above the limit

      await readAt(buyBoxHtml('14.00')); // held (below 15), but close to the recent median

      expect(sources().at(-1)).toBe('css-patterns-held');
      expect(intents()).toEqual([]);
      expect(alertSources()).toEqual(['css-patterns-held']);
    });

    it("doesn't arm on a held read that ends the guard's pending confirmation", async () => {
      seller = armedAmazonSeller();
      for (let i = 0; i < 4; i++) await readAt(productHtml('30.00'));
      await readAt(productHtml('10.00')); // a structured drop: pending, and the new baseline

      await readAt(buyBoxHtml('15.50')); // held (above 1.5x 10), not suspicious against the median of 30s

      expect(sources().at(-1)).toBe('css-patterns-held');
      expect(intents()).toEqual([]);
      expect(alertSources()).toEqual(['css-patterns-held']);
    });

    it("doesn't arm on a held read that restocks the seller", async () => {
      seller = armedAmazonSeller();
      await readAt(productHtml('30.00'));
      getDb().prepare("UPDATE tracker_urls SET availability = 'out_of_stock' WHERE id = ?").run(seller);

      await readAt(buyBoxHtml('5.00'));

      expect(intents()).toEqual([]);
      expect(getDb().prepare('SELECT alert_type, source FROM notifications WHERE tracker_url_id = ?').all(seller))
        .toEqual([{ alert_type: 'back_in_stock', source: 'css-patterns-held' }]);
    });

    it('a plain read at or below the buy limit arms one (control)', async () => {
      seller = armedAmazonSeller();

      await readAt(buyBoxHtml('15.00'));

      expect(sources()).toEqual(['css-patterns']);
      expect(intents()).toEqual([{ status: 'armed', price_at_arm: 15 }]);
      expect(armLogs()).toHaveLength(1);
      expect(alertSources()).toEqual([]);
    });

    it('a plain read that restocks the seller at or below the buy limit arms one (control)', async () => {
      seller = armedAmazonSeller();
      await readAt(productHtml('30.00')); // the structured baseline
      await readAt(buyBoxHtml('44.00')); // plain (within 1.5x 30): the guard's newest price
      getDb().prepare("UPDATE tracker_urls SET availability = 'out_of_stock' WHERE id = ?").run(seller);

      // Within the band of 30, so not held; but under half of 44, so the
      // plausibility guard would hold a threshold alert for confirmation.
      // Only the restock branch, which skips the guard, can arm it.
      await readAt(buyBoxHtml('18.00'));

      expect(sources().slice(-2)).toEqual(['css-patterns', 'css-patterns']);
      expect(intents()).toEqual([{ status: 'armed', price_at_arm: 18 }]);
      expect(armLogs()).toHaveLength(1);
      // The arm replaced the restock alert: "Ready to buy" went out, no price alert did.
      expect(sendDiscordPurchaseArm).toHaveBeenCalledTimes(1);
      expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
      expect(getDb().prepare('SELECT alert_type FROM notifications WHERE tracker_url_id = ?').all(seller)).toEqual([]);
    });

    it("doesn't arm on a regional Amazon store: its price isn't in the limit's dollars; its owner gets the price alert", async () => {
      const t = createTracker({ name: 'Widget', url: 'https://www.amazon.co.uk/dp/B0FAKE0001', user_id: owner, threshold_price: 20 }).id;
      getDb().prepare('UPDATE trackers SET buy_armed = 1 WHERE id = ?').run(t);
      seller = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t) as { id: number }).id;

      await readAt(buyBoxHtml('15.00'));

      expect(intents()).toEqual([]);
      expect(armLogs()).toHaveLength(0);
      expect(sendDiscordPurchaseArm).not.toHaveBeenCalled();
      expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
      expect(getDb().prepare('SELECT alert_type, source FROM notifications WHERE tracker_url_id = ?').all(seller))
        .toEqual([{ alert_type: 'threshold', source: 'css-patterns' }]);
    });
  });

  it('a back-in-stock alert from a held read is recorded as held', async () => {
    await structuredAt30();
    getDb().prepare("UPDATE tracker_urls SET availability = 'out_of_stock' WHERE id = ?").run(seller);

    await readAt(goneHtml('5.00'));

    expect(getDb().prepare('SELECT alert_type, source FROM notifications WHERE tracker_url_id = ?').all(seller))
      .toEqual([{ alert_type: 'back_in_stock', source: 'css-patterns-held' }]);
    expect(dealPrices()).toEqual([]);
  });

  it('a regex read is held the same way', async () => {
    await structuredAt30();

    await readAt(goneTextHtml('5.00'));

    expect(sources()).toEqual(['json-ld', 'regex-held']);
    expectPublicAt30();
  });

  it('rises are held too', async () => {
    await structuredAt30();

    await readAt(goneHtml('45.01'));
    expect(sources()).toEqual(['json-ld', 'css-patterns-held']);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: null, sample_count: 1 });
    expect(publicHistory()).toEqual([30]);

    await readAt(goneHtml('45.00'));
    expect(sources()).toEqual(['json-ld', 'css-patterns-held', 'css-patterns']);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 45, sample_count: 2 });
  });

  it('the band is 50% either way, edges included', async () => {
    await structuredAt30();

    await readAt(goneHtml('14.99'));
    await readAt(goneHtml('15.00'));

    expect(sources()).toEqual(['json-ld', 'css-patterns-held', 'css-patterns']);
  });

  it('a structured read releases it, and becomes the new baseline', async () => {
    await structuredAt30();
    await readAt(goneHtml('5.00'));

    await readAt(productHtml('6.00'));
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 6, lowest_ever_price: 6 });
    await readAt(goneHtml('5.00'));

    expect(sources()).toEqual(['json-ld', 'css-patterns-held', 'json-ld', 'css-patterns']);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 5, lowest_ever_price: 5 });
  });

  it('a page-wide read back within the band releases it', async () => {
    await structuredAt30();
    await readAt(goneHtml('5.00'));

    await readAt(goneHtml('25.00'));

    expect(sources()).toEqual(['json-ld', 'css-patterns-held', 'css-patterns']);
    expect(getTrackerUrlById(seller)).toMatchObject({ last_price: 25, last_source: 'css-patterns' });
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 25, lowest_ever_price: 25 });
    expect(publicHistory()).toEqual([25]);
  });

  it('a seller that was always page-wide is not affected', async () => {
    await readAt(goneHtml('30.00'));
    await readAt(goneHtml('5.00'));

    expect(sources()).toEqual(['css-patterns', 'css-patterns']);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 5, lowest_ever_price: 5 });
    expect(holdLogs()).toEqual([]);
  });

  it('the AI gate is unchanged: a held read counts as a deterministic price, and an AI read is never held', async () => {
    const savedEnv = { ...process.env };
    process.env.AI_ENABLED = 'true';
    process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
    try {
      await structuredAt30();
      await readAt(goneHtml('5.00'));
      // Only held rows left: the seller still has a deterministic price.
      getDb().prepare("DELETE FROM price_history WHERE tracker_url_id = ? AND source = 'json-ld'").run(seller);
      expect(hasDeterministicPriceForSeller(seller)).toBe(true);

      vi.mocked(callClaudeJson).mockResolvedValue({
        data: { price: '4.00', currency: 'USD', in_stock: true, page_kind: 'product' },
        inputTokens: 900, outputTokens: 30, cachedTokens: 0, latencyMs: 400,
      });
      // No '$', so the page-wide regex doesn't read it first.
      await readAt('<html><body><main><h1>Made-up Widget</h1><b>4.00 USD today</b></main></body></html>');

      expect(sources()).toEqual(['css-patterns-held', 'ai_fallback']);
    } finally {
      process.env = savedEnv;
    }
  });
});

describe('the structured baseline', () => {
  beforeEach(() => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    owner = Number(getDb().prepare(
      "INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('base@example.test', 'h', 'Pat', 'user', 1)",
    ).run().lastInsertRowid);
    tracker = createTracker({ name: 'Widget', url: STORE_URL, user_id: owner }).id;
    seller = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker) as { id: number }).id;
  });

  afterEach(() => {
    _setDbForTesting(null);
  });

  /** A row of the seller's, keyed on the store page as every row is after the v37 fill unless pageKey says otherwise. */
  const row = (price: number, source: string | null, at: string, pageKey: string | null = STORE_KEY): void => {
    getDb().prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, scraped_at, page_key) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(tracker, seller, price, 'USD', source, at, pageKey);
  };

  it('a row from before the page key fill (page_key NULL) can be the baseline', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(100, 'json-ld', '2026-12-01 10:00:00');
    row(10, 'json-ld', '2026-12-02 10:00:00', null);

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 10)).toBe('css-patterns');
  });

  it("a structured read on a page it couldn't name doesn't end a hold", async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(30, 'json-ld', '2026-12-01 10:00:00');
    row(5, 'css-patterns-held', '2026-12-02 10:00:00');
    row(5, 'json-ld', '2026-12-03 10:00:00', '');

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 5)).toBe('css-patterns-held');
  });

  it('on a tie on scraped_at, the later row (higher id) is the baseline', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(100, 'json-ld', '2026-12-01 10:00:00');
    row(10, 'microdata', '2026-12-01 10:00:00');

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 10)).toBe('css-patterns');
    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 100)).toBe('css-patterns-held');
  });

  it('the newest scraped_at wins over a higher id', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(10, 'json-ld', '2026-12-02 10:00:00');
    row(100, 'opengraph', '2026-12-01 10:00:00');

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'regex', 10)).toBe('regex');
  });

  it('a row with no source is never the baseline, nor a held, page-wide, CSS-selector, AI or zero-price row', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(100, 'shopify-json', '2026-12-01 10:00:00');
    row(10, null, '2026-12-02 10:00:00');
    row(10, 'css-patterns-held', '2026-12-03 10:00:00');
    row(10, 'css-patterns', '2026-12-04 10:00:00');
    row(10, 'css-selector', '2026-12-05 10:00:00');
    row(10, 'ai_fallback', '2026-12-06 10:00:00');
    row(0, 'json-ld', '2026-12-07 10:00:00');

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 10)).toBe('css-patterns-held');
    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 100)).toBe('css-patterns');
  });

  it('only a NULL-source row: no baseline, nothing held', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(100, null, '2026-12-01 10:00:00');

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 1)).toBe('css-patterns');
  });

  it('another seller\'s structured row is not this seller\'s baseline', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    const other = Number(getDb().prepare('INSERT INTO tracker_urls (tracker_id, url, position) VALUES (?, ?, 1)')
      .run(tracker, 'https://made-up-seller.example/listing/1').lastInsertRowid);
    getDb().prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source) VALUES (?, ?, 100, ?, ?)')
      .run(tracker, other, 'USD', 'json-ld');

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 1)).toBe('css-patterns');
  });

  it('the edges count exactly, in cents (a float ratio puts 15.30 / 10.20 above 1.5)', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(10.2, 'json-ld', '2026-12-01 10:00:00');
    const at = (price: number) => sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', price);

    expect([at(15.3), at(5.1), at(10.04 * 1.5)]).toEqual(['css-patterns', 'css-patterns', 'css-patterns']);
    expect([at(15.31), at(5.09)]).toEqual(['css-patterns-held', 'css-patterns-held']);
    row(10.04, 'json-ld', '2026-12-02 10:00:00');
    expect([at(15.06), at(15.07), at(5.02), at(5.01)]).toEqual(['css-patterns', 'css-patterns-held', 'css-patterns', 'css-patterns-held']);
  });

  it("a structured read that couldn't name its page (page_key '') is not the baseline", async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(100, 'json-ld', '2026-12-01 10:00:00');
    row(10, 'json-ld', '2026-12-02 10:00:00');
    getDb().prepare("UPDATE price_history SET page_key = '' WHERE price = 10").run();

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 10)).toBe('css-patterns-held');
    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 100)).toBe('css-patterns');
  });

  it("a structured read of the seller's on another page still counts (a soft-404 can redirect)", async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(100, 'json-ld', '2026-12-01 10:00:00');
    getDb().prepare("UPDATE price_history SET page_key = 'shop.example/products/old-widget'").run();

    expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, 'css-patterns', 10)).toBe('css-patterns-held');
  });

  it('a structured or other strategy is recorded as itself', async () => {
    const { sourceToRecord } = await import('./page-wide-hold.js');
    row(100, 'json-ld', '2026-12-01 10:00:00');

    for (const s of ['json-ld', 'microdata', 'opengraph', 'shopify-json', 'css-selector', 'ai_fallback']) {
      expect(sourceToRecord({ trackerId: tracker, trackerUrlId: seller }, s, 1)).toBe(s);
    }
  });
});
