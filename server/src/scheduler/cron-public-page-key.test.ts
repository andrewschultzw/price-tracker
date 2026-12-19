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
vi.mock('../scraper/strategies/css-selector.js', () => ({
  extractWithCssSelector: vi.fn(),
}));
vi.mock('../ai/client.js', async importOriginal => {
  const real = await importOriginal<typeof import('../ai/client.js')>();
  return { ...real, callClaude: vi.fn(), callClaudeJson: vi.fn() };
});
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  createTracker, addTrackerUrl, deleteTrackerUrl, setSetting, getTrackerById, getTrackerUrlById,
  getStatsForNormalizedUrl, getDailyMinHistoryForNormalizedUrl, getCommunityDealFeed, getOverlapForTracker,
} from '../db/queries.js';
import { runMigrations } from '../db/migrations.js';
import { checkTrackerUrl } from './cron.js';
import { fetchPageContent } from '../scraper/browser.js';
import { extractWithCssSelector } from '../scraper/strategies/css-selector.js';
import { callClaudeJson } from '../ai/client.js';
import { getDailyMinHistoryForTracker } from '../db/queries.js';

/**
 * A product's public page, its history, Deals and the community low count
 * only prices read on that page: the final URL the fetch loaded, after
 * redirects. Never a key the page claims for itself (a canonical link,
 * og:url, JSON-LD url), and never a tracker's other sellers on other sites.
 * Made-up users, stores and products only: this repo is public.
 */

const STORE_URL = 'https://shop.example/products/made-up-widget';
const STORE_KEY = 'shop.example/products/made-up-widget';
const SELLER_URL = 'https://made-up-seller.example/listing/1';
const SELLER_KEY = 'made-up-seller.example/listing/1';

/** A product page whose JSON-LD offer has this price. */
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

/** A page on another site that says it is the store's product page everywhere it can. */
function claimingHtml(price: string): string {
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: 'Made-up Widget',
    url: STORE_URL,
    '@id': STORE_URL,
    offers: { '@type': 'Offer', price, priceCurrency: 'USD', availability: 'https://schema.org/InStock', url: STORE_URL },
  };
  return '<html><head><title>Made-up Widget</title>'
    + `<link rel="canonical" href="${STORE_URL}">`
    + `<meta property="og:url" content="${STORE_URL}">`
    + '<meta property="og:title" content="Made-up Widget">'
    + `<script type="application/ld+json">${JSON.stringify(ld)}</script></head>`
    + '<body><h1>Made-up Widget</h1></body></html>';
}

/**
 * What each URL serves: its HTML, the URL the navigation response ends on,
 * and where the page was when its HTML was read (a script can move it).
 */
const site = new Map<string, { html: string; finalUrl?: string; readOnUrl?: string | null }>();

function seedOptedInUser(email: string): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
  setSetting('share_in_deal_feed', 'true', id);
  setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/fake', id);
  return id;
}

const primaryOf = (trackerId: number): number =>
  (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(trackerId) as { id: number }).id;

function giveStorePageTitle(): void {
  getDb().prepare('UPDATE public_product_slugs SET product_title = ? WHERE normalized_url = ?').run('Made-up Widget', STORE_KEY);
}

const dealsOnStorePage = () => getCommunityDealFeed().filter(d => d.normalized_url === STORE_KEY);
const historyPrices = (key: string): number[] => getDailyMinHistoryForNormalizedUrl(key).map(r => r.price);

describe('public prices count only on the page each price was read on', () => {
  let storeUser: number;
  let store: number;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    site.clear();
    site.set(STORE_URL, { html: productHtml('30.00') });
    vi.mocked(fetchPageContent).mockImplementation(async (url: string) => {
      const page = site.get(url);
      if (!page) throw new Error('no such made-up page');
      const finalUrl = page.finalUrl ?? url;
      return { html: page.html, finalUrl, readOnUrl: page.readOnUrl === undefined ? finalUrl : page.readOnUrl };
    });

    // The popular product: read at 30 on the store's own page.
    storeUser = seedOptedInUser('store-fan@example.test');
    store = createTracker({ name: 'Widget', url: STORE_URL, user_id: storeUser, threshold_price: 20 }).id;
    giveStorePageTitle();
    await checkTrackerUrl(primaryOf(store));
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 30, lowest_ever_price: 30, sample_count: 1 });
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  /** The store page's numbers are exactly those of the store's own read at 30. */
  function expectStorePageUntouched(): void {
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 30, lowest_ever_price: 30, sample_count: 1 });
    expect(historyPrices(STORE_KEY)).toEqual([30]);
    expect(getDailyMinHistoryForNormalizedUrl(STORE_KEY, Date.now() - 86_400_000).map(r => r.price)).toEqual([30]);
    expect(getOverlapForTracker(store, storeUser)!.communityLow).toBe(30);
    expect(dealsOnStorePage()).toEqual([]);
  }

  it("a seller whose page claims the store's URL (canonical, og:url, JSON-LD url) keeps its own key", async () => {
    const other = seedOptedInUser('someone-else@example.test');
    const t = createTracker({ name: 'Widget', url: SELLER_URL, user_id: other, threshold_price: 100 });
    site.set(SELLER_URL, { html: claimingHtml('1.00') });

    await checkTrackerUrl(primaryOf(t.id));

    const seller = getTrackerUrlById(primaryOf(t.id))!;
    expect(seller.last_price).toBe(1);
    expect(seller.page_key).toBe(SELLER_KEY);
    expect(getTrackerById(t.id)!.normalized_url).toBe(SELLER_KEY);
    const rows = getDb().prepare('SELECT page_key FROM price_history WHERE tracker_id = ?').all(t.id);
    expect(rows).toEqual([{ page_key: SELLER_KEY }]);
    const alerts = getDb().prepare('SELECT page_key FROM notifications WHERE tracker_id = ?').all(t.id);
    expect(alerts).toEqual([{ page_key: SELLER_KEY }]);
    expectStorePageUntouched();
  });

  it("a read's price row and alert record this build's key rule, so the start-up pass never moves them", async () => {
    const t = createTracker({ name: 'Widget', url: SELLER_URL, user_id: seedOptedInUser('rule@example.test'), threshold_price: 100 });
    site.set(SELLER_URL, { html: productHtml('1.00') });

    await checkTrackerUrl(primaryOf(t.id));

    expect(getDb().prepare('SELECT key_rule FROM price_history WHERE tracker_id = ?').all(t.id)).toEqual([{ key_rule: 2 }]);
    expect(getDb().prepare('SELECT key_rule FROM notifications WHERE tracker_id = ?').all(t.id)).toEqual([{ key_rule: 2 }]);
  });

  it("a tracker's second seller on another site stays off the store page, its history, Deals and the community low", async () => {
    const second = addTrackerUrl(store, SELLER_URL);
    site.set(SELLER_URL, { html: productHtml('0.50') });

    await checkTrackerUrl(second.id);

    expect(getTrackerUrlById(second.id)!.last_price).toBe(0.5);
    // The alert fired and was recorded, on the seller's own page.
    expect(getDb().prepare('SELECT price, page_key FROM notifications WHERE tracker_id = ?').all(store))
      .toEqual([{ price: 0.5, page_key: SELLER_KEY }]);
    expectStorePageUntouched();
  });

  it('a second seller on the same page counts', async () => {
    const second = addTrackerUrl(store, 'https://www.shop.example/products/made-up-widget?utm_source=made-up');
    site.set('https://www.shop.example/products/made-up-widget?utm_source=made-up', { html: productHtml('15.00') });

    await checkTrackerUrl(second.id);

    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 15, lowest_ever_price: 15, sample_count: 2 });
    expect(historyPrices(STORE_KEY)).toEqual([15]);
    expect(getOverlapForTracker(store, storeUser)!.communityLow).toBe(15);
    expect(dealsOnStorePage()).toEqual([expect.objectContaining({ current_price: 15 })]);
  });

  it('a seller whose link redirects to the store page counts there: the price was read on that page', async () => {
    const second = addTrackerUrl(store, SELLER_URL);
    site.set(SELLER_URL, { html: productHtml('15.00'), finalUrl: STORE_URL });

    await checkTrackerUrl(second.id);

    expect(getTrackerUrlById(second.id)!.page_key).toBe(STORE_KEY);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 15, sample_count: 2 });
    expect(dealsOnStorePage()).toEqual([expect.objectContaining({ current_price: 15 })]);
  });

  it("a seller's own-page prices stay on its own key after its link starts redirecting to the store page", async () => {
    const second = addTrackerUrl(store, SELLER_URL);
    site.set(SELLER_URL, { html: productHtml('1.00') });
    await checkTrackerUrl(second.id);
    // Later the seller's link sends the fetch to the store's real page.
    site.set(SELLER_URL, { html: productHtml('28.00'), finalUrl: STORE_URL });
    await checkTrackerUrl(second.id);

    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 28, lowest_ever_price: 28, sample_count: 2 });
    expect(historyPrices(STORE_KEY)).toEqual([28]);
    expect(dealsOnStorePage().map(d => d.current_price)).not.toContain(1);
  });

  it("a deleted seller's prices and alerts leave the page", async () => {
    const sameUrl = 'https://www.shop.example/products/made-up-widget?ref=made-up';
    const second = addTrackerUrl(store, sameUrl);
    site.set(sameUrl, { html: productHtml('15.00') });
    await checkTrackerUrl(second.id);
    expect(getStatsForNormalizedUrl(STORE_KEY).sample_count).toBe(2);
    expect(dealsOnStorePage()).toHaveLength(1);

    expect(deleteTrackerUrl(second.id, store).deleted).toBe(true);

    expectStorePageUntouched();
  });

  it("a CSS-selector read counts on the page the load landed on, not the requested URL's", async () => {
    const other = seedOptedInUser('selector@example.test');
    const t = createTracker({
      name: 'Widget', url: `${STORE_URL}?ref=made-up`, css_selector: '.price', user_id: other, threshold_price: 100,
    });
    expect(t.normalized_url).toBe(STORE_KEY);
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 1, title: null, readOnUrl: 'https://made-up-seller.example/landing' });

    await checkTrackerUrl(primaryOf(t.id));

    expect(getTrackerUrlById(primaryOf(t.id))!.page_key).toBe('made-up-seller.example/landing');
    expect(getDb().prepare('SELECT page_key FROM price_history WHERE tracker_id = ?').all(t.id))
      .toEqual([{ page_key: 'made-up-seller.example/landing' }]);
    expectStorePageUntouched();
  });

  it("a CSS-selector load that lands on another product doesn't name the tracker's page after it", async () => {
    const pageTitle = () =>
      (getDb().prepare('SELECT product_title FROM public_product_slugs WHERE normalized_url = ?').get(STORE_KEY) as { product_title: string }).product_title;
    getDb().prepare("UPDATE trackers SET css_selector = '.price' WHERE id = ?").run(store);
    vi.mocked(extractWithCssSelector).mockResolvedValue({
      price: 29, title: 'Another Made-up Thing', readOnUrl: 'https://made-up-seller.example/another-thing',
    });

    await checkTrackerUrl(primaryOf(store));

    expect(pageTitle()).toBe('Made-up Widget');
    // Control: a selector read on the page itself still names it.
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 29, title: 'Made-up Widget, Blue', readOnUrl: STORE_URL });
    await checkTrackerUrl(primaryOf(store));
    expect(pageTitle()).toBe('Made-up Widget, Blue');
  });

  it("a CSS-selector read that can't name its page counts on no page, and the start-up fill leaves it so", async () => {
    const other = seedOptedInUser('selector@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, css_selector: '.price', user_id: other, threshold_price: 100 });
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 1, title: null, readOnUrl: null });

    await checkTrackerUrl(primaryOf(t.id));
    runMigrations();

    expect(getTrackerUrlById(primaryOf(t.id))).toMatchObject({ last_price: 1, page_key: '' });
    expect(getDb().prepare('SELECT page_key FROM price_history WHERE tracker_id = ?').all(t.id)).toEqual([{ page_key: '' }]);
    expect(getDb().prepare('SELECT page_key FROM notifications WHERE tracker_id = ?').all(t.id)).toEqual([{ page_key: '' }]);
    expectStorePageUntouched();
  });

  it("a primary seller's page a script moved before the read: its price counts nowhere, and the tracker keeps its page and title", async () => {
    const movedHtml = productHtml('0.50').split('Made-up Widget').join('Another Made-up Thing');
    site.set(STORE_URL, { html: movedHtml, readOnUrl: null });

    await checkTrackerUrl(primaryOf(store));

    expect(getTrackerUrlById(primaryOf(store))).toMatchObject({ last_price: 0.5, page_key: '' });
    expect(getTrackerById(store)!.normalized_url).toBe(STORE_KEY);
    expect(getDb().prepare('SELECT product_title FROM public_product_slugs WHERE normalized_url = ?').get(STORE_KEY))
      .toEqual({ product_title: 'Made-up Widget' });
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: null, lowest_ever_price: 30, sample_count: 1 });
    expect(historyPrices(STORE_KEY)).toEqual([30]);
    expect(dealsOnStorePage()).toEqual([]);
  });

  it("a page that moved while its HTML was read counts on no page", async () => {
    const sameUrl = 'https://www.shop.example/products/made-up-widget?ref=made-up';
    const second = addTrackerUrl(store, sameUrl);
    site.set(sameUrl, { html: productHtml('0.50'), readOnUrl: null });

    await checkTrackerUrl(second.id);

    expect(getTrackerUrlById(second.id)).toMatchObject({ last_price: 0.5, page_key: '' });
    expectStorePageUntouched();
  });

  it("a CSS-selector read on the store page itself counts on no public surface, and stays in its owner's own history", async () => {
    const other = seedOptedInUser('selector@example.test');
    const t = createTracker({ name: 'Widget', url: STORE_URL, css_selector: '.price', user_id: other, threshold_price: 100 });
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 1, title: null, readOnUrl: STORE_URL });

    await checkTrackerUrl(primaryOf(t.id));

    expect(getTrackerUrlById(primaryOf(t.id))).toMatchObject({ last_price: 1, page_key: STORE_KEY, last_source: 'css-selector' });
    expect(getDb().prepare('SELECT page_key, source FROM notifications WHERE tracker_id = ?').all(t.id))
      .toEqual([{ page_key: STORE_KEY, source: 'css-selector' }]);
    expectStorePageUntouched();
    expect(getDailyMinHistoryForTracker(t.id).map(r => r.price)).toEqual([1]);
  });

  it("a newer CSS-selector alert doesn't hide the tracker's older structured deal on Deals", async () => {
    const other = seedOptedInUser('switcher@example.test');
    setSetting('discord_cooldown_hours', '0', other); // so the second, lower read alerts too
    const t = createTracker({ name: 'Widget', url: `${STORE_URL}?ref=made-up`, user_id: other, threshold_price: 26 });
    site.set(`${STORE_URL}?ref=made-up`, { html: productHtml('25.00') });
    await checkTrackerUrl(primaryOf(t.id));
    expect(dealsOnStorePage()).toEqual([expect.objectContaining({ current_price: 25 })]);
    // The owner adds a selector, whose next read is lower.
    getDb().prepare("UPDATE trackers SET css_selector = '.price' WHERE id = ?").run(t.id);
    vi.mocked(extractWithCssSelector).mockResolvedValue({ price: 24, title: null, readOnUrl: STORE_URL });

    await checkTrackerUrl(primaryOf(t.id));

    expect(getDb().prepare('SELECT price, source FROM notifications WHERE tracker_id = ? ORDER BY id').all(t.id))
      .toEqual([{ price: 25, source: 'json-ld' }, { price: 24, source: 'css-selector' }]);
    expect(dealsOnStorePage()).toEqual([expect.objectContaining({ current_price: 25 })]);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 30, lowest_ever_price: 25, sample_count: 2 });
  });

  it('an AI fallback read counts on no public surface, and stays in its owner\'s own history', async () => {
    const savedEnv = { ...process.env };
    process.env.AI_ENABLED = 'true';
    process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
    try {
      // Amazon skips the page-wide regex, so a visible price only the model reads is realistic there.
      const amazonUrl = 'https://www.amazon.com/dp/B0FAKE1234';
      const fan = seedOptedInUser('amazon-fan@example.test');
      const reader = seedOptedInUser('ai@example.test');
      const fanTracker = createTracker({ name: 'Widget', url: amazonUrl, user_id: fan });
      const t = createTracker({ name: 'Widget', url: amazonUrl, user_id: reader });
      // Structured reads first: the AI fallback only helps a seller read that way before.
      site.set(amazonUrl, { html: productHtml('29.00') });
      await checkTrackerUrl(primaryOf(fanTracker.id));
      site.set(amazonUrl, { html: productHtml('28.00') });
      await checkTrackerUrl(primaryOf(t.id));
      const key = getTrackerUrlById(primaryOf(t.id))!.page_key!;
      expect(key).not.toBe('');
      expect(getStatsForNormalizedUrl(key)).toMatchObject({ lowest_current_price: 28, lowest_ever_price: 28, sample_count: 2 });
      // Then only the model finds a price.
      site.set(amazonUrl, { html: '<html><body><main><h1>Made-up Widget</h1><b>$27.00 today</b></main></body></html>' });
      vi.mocked(callClaudeJson).mockResolvedValue({
        data: { price: '$27.00', currency: 'USD', in_stock: true, page_kind: 'product' },
        inputTokens: 900, outputTokens: 30, cachedTokens: 0, latencyMs: 400,
      });

      await checkTrackerUrl(primaryOf(t.id));

      expect(getTrackerUrlById(primaryOf(t.id))).toMatchObject({ last_price: 27, last_source: 'ai_fallback', page_key: key });
      // The AI read is in no figure; the seller's current price no longer counts either.
      expect(getStatsForNormalizedUrl(key)).toMatchObject({ lowest_current_price: 29, lowest_ever_price: 28, sample_count: 2 });
      expect(historyPrices(key)).toEqual([28]);
      expect(getDailyMinHistoryForNormalizedUrl(key, Date.now() - 86_400_000).map(r => r.price)).toEqual([28]);
      expect(getOverlapForTracker(fanTracker.id, fan)!.communityLow).toBe(29);
      expect(getDailyMinHistoryForTracker(t.id).map(r => r.price)).toEqual([27]);
    } finally {
      process.env = savedEnv;
    }
  });

  it('a primary link that redirects counts under the key it resolved to', async () => {
    const other = seedOptedInUser('short-link@example.test');
    const shortUrl = 'https://go.made-up-seller.example/r/made-up-code';
    site.set(shortUrl, { html: productHtml('25.00'), finalUrl: STORE_URL });
    const t = createTracker({ name: 'Widget', url: shortUrl, user_id: other, threshold_price: 26 });

    await checkTrackerUrl(primaryOf(t.id));

    expect(getTrackerById(t.id)!.normalized_url).toBe(STORE_KEY);
    expect(getStatsForNormalizedUrl(STORE_KEY)).toMatchObject({ lowest_current_price: 25, sample_count: 2 });
    expect(dealsOnStorePage()).toEqual([expect.objectContaining({ current_price: 25 })]);
  });
});
