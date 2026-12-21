import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// The real extractor and scheduler run; only the page fetch and the alert
// sender are mocked. Made-up stores, products and users only.
vi.mock('../scraper/browser.js', () => ({
  fetchPageContent: vi.fn(),
}));
vi.mock('../scraper/shopify.js', () => ({
  tryShopifyProduct: vi.fn().mockResolvedValue(null),
}));
vi.mock('../scraper/strategies/css-selector.js', () => ({
  extractWithCssSelector: vi.fn(),
}));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker } from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { fetchPageContent } from '../scraper/browser.js';
import { extractWithCssSelector } from '../scraper/strategies/css-selector.js';

/** A product page whose JSON-LD offer says dollars, whatever store it is on. */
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

const site = new Map<string, { html: string; finalUrl?: string }>();

const primaryOf = (trackerId: number): number =>
  (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(trackerId) as { id: number }).id;

const storedCurrencies = (trackerId: number): string[] =>
  (getDb().prepare('SELECT currency FROM price_history WHERE tracker_id = ?').all(trackerId) as Array<{ currency: string }>)
    .map(r => r.currency);

describe("a reading is stored in its store's currency", () => {
  let user: number;

  beforeEach(() => {
    vi.clearAllMocks();
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    site.clear();
    vi.mocked(fetchPageContent).mockImplementation(async (url: string) => {
      const page = site.get(url);
      if (!page) throw new Error('no such made-up page');
      const finalUrl = page.finalUrl ?? url;
      return { html: page.html, finalUrl, readOnUrl: finalUrl };
    });
    user = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it("a regional store's page: its currency, not the page's own 'USD'", async () => {
    const url = 'https://www.ebay.co.uk/itm/123456789';
    site.set(url, { html: productHtml('30.00') });
    const t = createTracker({ name: 'Widget', url, user_id: user });
    await checkTrackerUrl(primaryOf(t.id));
    expect(storedCurrencies(t.id)).toEqual(['GBP']);
  });

  it('a link that leads to a regional store: the currency of the page it led to', async () => {
    const url = 'https://go.example/r/made-up-1';
    site.set(url, { html: productHtml('30.00'), finalUrl: 'https://www.ebay.de/itm/987654321' });
    const t = createTracker({ name: 'Widget', url, user_id: user });
    await checkTrackerUrl(primaryOf(t.id));
    expect(storedCurrencies(t.id)).toEqual(['EUR']);
  });

  it("a CSS-selector read: the currency of where the load landed, not the link asked for", async () => {
    const url = 'https://go.example/r/made-up-2';
    vi.mocked(extractWithCssSelector).mockResolvedValue({
      price: 30, readOnUrl: 'https://www.ebay.co.uk/itm/123456789', title: null,
    } as Awaited<ReturnType<typeof extractWithCssSelector>>);
    const t = createTracker({ name: 'Widget', url, user_id: user, css_selector: '.made-up-price' });
    await checkTrackerUrl(primaryOf(t.id));
    expect(extractWithCssSelector).toHaveBeenCalled();
    expect(storedCurrencies(t.id)).toEqual(['GBP']);
  });

  it('a US store: dollars, as before', async () => {
    const url = 'https://shop.example/products/made-up-widget';
    site.set(url, { html: productHtml('30.00') });
    const t = createTracker({ name: 'Widget', url, user_id: user });
    await checkTrackerUrl(primaryOf(t.id));
    expect(storedCurrencies(t.id)).toEqual(['USD']);
  });
});
