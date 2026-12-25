import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const createContext = vi.fn();
const recycleBrowser = vi.fn(async () => {});
vi.mock('../browser.js', async (importOriginal) => ({
  // The real bot-check test and timeout helper; only the browser itself is faked.
  ...(await importOriginal<typeof import('../browser.js')>()),
  createContext: () => createContext(),
  closeContextSafely: (c: { close(): Promise<void> }) => c.close(),
  recycleBrowser: () => recycleBrowser(),
}));

import { extractWithCssSelector } from './css-selector.js';
import { MAX_PAGE_LENGTH, PAGE_DEFAULT_TIMEOUT_MS, SCRAPE_HARD_TIMEOUT_MS } from '../browser.js';
import { logger } from '../../logger.js';
import {
  _resetShopifyPoolForTests,
  markShopifyHost,
  reportShopify429,
  shopifyBackoffUntil,
  ShopifyThrottledError,
} from '../shopify-pool.js';

const PRODUCT_HTML = `<html><head><title>Made-up Rod | Made-up Store</title>
<script type="application/ld+json">{"@type":"Product","name":"Made-up Carbon Rod 7ft"}</script>
</head><body><span class="price">$12.34</span></body></html>`;

/** A fake Playwright context whose one page answers goto with `status`. */
function fakeContext(
  status: number,
  headers: Record<string, string> = {},
  content: () => Promise<string> = async () => PRODUCT_HTML,
  element: unknown = { textContent: async () => '$12.34' },
  url: () => string = () => 'https://plain.example/item',
) {
  const page = {
    route: vi.fn(),
    goto: vi.fn().mockResolvedValue({ status: () => status, headers: () => headers }),
    waitForTimeout: vi.fn(),
    $: vi.fn().mockResolvedValue(element),
    content: vi.fn(content),
    url: vi.fn(url),
  };
  return { newPage: async () => page, close: vi.fn(), page };
}

describe('extractWithCssSelector and the Shopify pool', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    createContext.mockReset();
  });

  it('a known Shopify store is not loaded while the pool backs off', async () => {
    markShopifyHost('shop.example');
    reportShopify429('120');
    await expect(extractWithCssSelector('https://shop.example/products/a', '.price'))
      .rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(createContext).not.toHaveBeenCalled();
  });

  it('a 429 page from a known Shopify store backs off the pool and defers (not a selector miss)', async () => {
    markShopifyHost('shop.example');
    createContext.mockResolvedValue(fakeContext(429, { 'retry-after': '60' }));
    await expect(extractWithCssSelector('https://shop.example/products/a', '.price'))
      .rejects.toBeInstanceOf(ShopifyThrottledError);
    expect(shopifyBackoffUntil()).not.toBeNull();
  });

  it('an ordinary page still reads the selector', async () => {
    createContext.mockResolvedValue(fakeContext(200));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toMatchObject({ price: 12.34 });
  });
});

describe('extractWithCssSelector reads the product title from the same page', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    createContext.mockReset();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
  });

  it('returns the page title next to the price, with one page load', async () => {
    const ctx = fakeContext(200);
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: 'Made-up Carbon Rod 7ft', readOnUrl: 'https://plain.example/item' });
    expect(createContext).toHaveBeenCalledTimes(1);
    expect(ctx.page.goto).toHaveBeenCalledTimes(1);
  });

  it('a selector miss reads no title and returns null', async () => {
    const ctx = fakeContext(200, {}, undefined, null);
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).toBeNull();
    expect(ctx.page.content).not.toHaveBeenCalled();
  });

  it('a page that navigated after the price was read gives no title, keeps the price', async () => {
    const urls = ['https://plain.example/item', 'https://plain.example/region-picker'];
    const ctx = fakeContext(200, {}, undefined, undefined, () => urls.shift() ?? 'https://plain.example/region-picker');
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: null });
  });

  it('a page over the length limit gives no title, keeps the price', async () => {
    createContext.mockResolvedValue(fakeContext(200, {}, async () => PRODUCT_HTML.padEnd(MAX_PAGE_LENGTH + 1)));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
  });

  it('a page with no usable title gives a null title and keeps the price', async () => {
    createContext.mockResolvedValue(fakeContext(200, {}, async () => '<html><body>$12.34</body></html>'));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
  });

  // Review of #134: a first title names the public page for good, so it may
  // only come from the requested product's own page. The wrong pages below
  // carry real product markup, so only the gate under test can stop it.
  const WRONG = 'Made-up Wrong Product';
  const wrongPage = (head: string) =>
    `<html><head>${head}<script type="application/ld+json">{"@type":"Product","name":"${WRONG}"}</script></head>` +
    '<body><div class="recs"><span class="price">$12.34</span></div></body></html>';
  it('an error answer (404) with a matching price element gives no title', async () => {
    const ctx = fakeContext(404, {}, async () => wrongPage("<title>Sorry, we couldn't find that page - Store.example</title>"));
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: null });
    expect(ctx.page.content).not.toHaveBeenCalled();
  });

  it('a "no longer available" page answering 200 gives no title: only product markup counts', async () => {
    const html = `<html><head><title>Oops! This product is no longer available | Store</title>
      <meta property="og:title" content="Oops! This product is no longer available"></head>
      <body><div class="recs"><span class="price">$12.34</span></div></body></html>`;
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
  });

  it('a "no longer available" page answering 200 whose only Product is a recommendation gives no title', async () => {
    // The #134 round-3 reviewer's probe: an ItemList of recommended Products.
    const html = `<html><head><title>No longer available</title><script type="application/ld+json">` +
      '{"@type":"ItemList","itemListElement":[{"@type":"ListItem","item":{"@type":"Product","name":"Recommended Other Rod"}}]}' +
      '</script></head><body><div class="recs"><span class="price">$12.34</span></div></body></html>';
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
  });

  it("Amazon's own title element names the product", async () => {
    const html = '<html><head><title>Amazon.com: Made-up Reel : Sports</title></head><body><span id="productTitle"> Made-up Spinning Reel 3000 </span></body></html>';
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: 'Made-up Spinning Reel 3000', readOnUrl: 'https://plain.example/item' });
  });

  it('the picture comes only from the product data, under the title\'s conditions', async () => {
    const html = '<meta property="og:image" content="https://cdn.example/share.jpg">'
      + '<script type="application/ld+json">{"@type":"Product","name":"Made-up Rod","image":"/rod.jpg"}</script>';
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toMatchObject({ price: 12.34, picture: { url: 'https://plain.example/rod.jpg', fromProduct: true } });
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html.split('<script')[0]));
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).not.toHaveProperty('picture');
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html, undefined, () => 'https://plain.example/other'));
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).not.toHaveProperty('picture');
  });

  it('no response from the load gives no title, keeps the price', async () => {
    const ctx = fakeContext(200);
    ctx.page.goto.mockResolvedValue(null);
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: null });
  });

  it('a bot-check page gives no title', async () => {
    createContext.mockResolvedValue(fakeContext(200, {}, async () => wrongPage('<title>Robot Check</title>')));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
  });

  it('a load redirected to another page (a category) gives no title for the requested product', async () => {
    const html = wrongPage('<meta property="og:title" content="Made-up Fishing Rods">');
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html, undefined, () => 'https://plain.example/c/fishing-rods'));
    expect(await extractWithCssSelector('https://plain.example/p/discontinued-rod', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/c/fishing-rods' });
  });

  it('a load that lands on the same product under another form of its address keeps the title', async () => {
    createContext.mockResolvedValue(fakeContext(200, {}, undefined, undefined, () => 'https://plain.example/item/'));
    expect(await extractWithCssSelector('https://plain.example/item?utm_source=made-up', '.price'))
      .toEqual({ price: 12.34, title: 'Made-up Carbon Rod 7ft', readOnUrl: 'https://plain.example/item/' });
  });

  it('a navigation while the price is read gives no title', async () => {
    let current = 'https://plain.example/item';
    const element = { textContent: async () => { current = 'https://plain.example/region'; return '$12.34'; } };
    const html = wrongPage('<title>Choose your region | Store</title>');
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html, element, () => current));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: null });
  });

  it('a navigation while the price is read is caught even when it stays on the same product key', async () => {
    // The reference address is read before the selector runs; read after the
    // price, it would already be the new one and the change would pass.
    let current = 'https://plain.example/item';
    const element = { textContent: async () => { current = 'https://plain.example/item?utm_source=made-up-geo'; return '$12.34'; } };
    const html = wrongPage('<title>Choose your region | Store</title>');
    createContext.mockResolvedValue(fakeContext(200, {}, async () => html, element, () => current));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: null });
  });

  it('a navigation while the selector runs is caught (the landed address is read before it)', async () => {
    let current = 'https://plain.example/item';
    const ctx = fakeContext(200, {}, async () => wrongPage('<title>Choose your region</title>'), undefined, () => current);
    const element = { textContent: async () => '$12.34' };
    ctx.page.$.mockImplementation(async () => { current = 'https://plain.example/item?utm_source=made-up-geo'; return element; });
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: null });
  });

  it('selector text that is not a price returns null and reads no title', async () => {
    const ctx = fakeContext(200, {}, undefined, { textContent: async () => 'Sold out' });
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).toBeNull();
    expect(ctx.page.content).not.toHaveBeenCalled();
  });

  it('an empty selector element returns null and reads no title', async () => {
    const ctx = fakeContext(200, {}, undefined, { textContent: async () => '' });
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).toBeNull();
    expect(ctx.page.content).not.toHaveBeenCalled();
  });

  it('a failed title read keeps the price and logs a warning', async () => {
    createContext.mockResolvedValue(fakeContext(200, {}, async () => { throw new Error('made-up page closed'); }));
    expect(await extractWithCssSelector('https://plain.example/item', '.price'))
      .toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0][1]).toBe('CSS selector page title read failed');
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('extractWithCssSelector is bounded like any page load', () => {
  beforeEach(() => {
    _resetShopifyPoolForTests();
    createContext.mockReset();
    recycleBrowser.mockClear();
    vi.mocked(logger.error).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a slow price read leaves the title only the time left: a wedged title still keeps the price', async () => {
    vi.useFakeTimers();
    const ctx = fakeContext(200);
    // The price takes 50 s to read; then the title read never answers.
    ctx.page.$.mockResolvedValue({ textContent: () => new Promise(r => setTimeout(() => r('$12.34'), 50_000)) });
    ctx.page.content.mockReturnValue(new Promise(() => {}));
    createContext.mockResolvedValue(ctx);
    const result = extractWithCssSelector('https://plain.example/item', '.price');

    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(await result).toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
    expect(recycleBrowser).not.toHaveBeenCalled();
  });

  it('no time left for a title: none is read, the price is kept', async () => {
    vi.useFakeTimers();
    const ctx = fakeContext(200);
    ctx.page.$.mockResolvedValue({ textContent: () => new Promise(r => setTimeout(() => r('$12.34'), SCRAPE_HARD_TIMEOUT_MS - 500)) });
    createContext.mockResolvedValue(ctx);
    const result = extractWithCssSelector('https://plain.example/item', '.price');

    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS - 500);
    expect(await result).toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
    expect(ctx.page.content).not.toHaveBeenCalled();
    expect(recycleBrowser).not.toHaveBeenCalled();
  });

  it.each([
    ['the selector query', (ctx: ReturnType<typeof fakeContext>) => { ctx.page.$.mockReturnValue(new Promise(() => {})); }],
    ['the element text', (ctx: ReturnType<typeof fakeContext>) => { ctx.page.$.mockResolvedValue({ textContent: () => new Promise(() => {}) }); }],
  ])('a page that wedges in %s: a miss after the hard limit, the context closed, the browser recycled', async (_label, wedge) => {
    vi.useFakeTimers();
    const ctx = fakeContext(200);
    wedge(ctx);
    createContext.mockResolvedValue(ctx);
    let settled = false;
    const result = extractWithCssSelector('https://plain.example/item', '.price').finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeNull();
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(recycleBrowser).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      { url: 'https://plain.example/item', selector: '.price', timeoutMs: SCRAPE_HARD_TIMEOUT_MS },
      'CSS selector page read timed out; recycling the browser',
    );
  });

  it('a title read that wedges keeps the price: no title after its own shorter limit, no recycle', async () => {
    vi.useFakeTimers();
    const ctx = fakeContext(200);
    ctx.page.content.mockReturnValue(new Promise(() => {}));
    createContext.mockResolvedValue(ctx);
    vi.mocked(logger.warn).mockClear();
    let settled = false;
    const result = extractWithCssSelector('https://plain.example/item', '.price').finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(PAGE_DEFAULT_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ price: 12.34, title: null, readOnUrl: 'https://plain.example/item' });
    expect(vi.mocked(logger.warn).mock.calls[0][1]).toBe('CSS selector page title read failed');
    expect(recycleBrowser).not.toHaveBeenCalled();
  });

  it('a title read that fails after the hard limit has ended the read logs no warning (the timeout is the report)', async () => {
    // Only the timers are faked: the clock the title's limit is worked out
    // from lags them, as a late timer does, so the hard limit fires while
    // the title read is still within its own.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ctx = fakeContext(200);
    ctx.page.$.mockResolvedValue({ textContent: () => new Promise(r => setTimeout(() => r('$12.34'), 50_000)) });
    // The title read ends when its page is closed under it.
    ctx.page.content.mockReturnValue(new Promise((_, reject) => {
      ctx.close.mockImplementation(async () => reject(new Error('made-up target closed')));
    }));
    createContext.mockResolvedValue(ctx);
    vi.mocked(logger.warn).mockClear();
    const result = extractWithCssSelector('https://plain.example/item', '.price');

    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(await result).toBeNull();
    expect(ctx.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(vi.mocked(logger.error).mock.calls.map(c => c[1])).toEqual(['CSS selector page read timed out; recycling the browser']);
  });

  it('an ordinary failure is not a timeout: no recycle', async () => {
    const ctx = fakeContext(200);
    ctx.page.$.mockRejectedValue(new Error('made-up target closed'));
    createContext.mockResolvedValue(ctx);
    expect(await extractWithCssSelector('https://plain.example/item', '.price')).toBeNull();
    expect(recycleBrowser).not.toHaveBeenCalled();
    expect(vi.mocked(logger.error).mock.calls[0][1]).toBe('CSS selector extraction failed');
  });
});
