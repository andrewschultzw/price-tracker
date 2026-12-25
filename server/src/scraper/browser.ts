import { chromium, Browser, BrowserContext } from 'playwright';
import { getNextUserAgent } from './user-agents.js';
import { ScrapeError } from './retry.js';
import { failureKindForHttpStatus } from './failure-kind.js';
import { acquireShopifySlot, isShopifyUrl, noteShopifyPageResponse } from './shopify-pool.js';
import { plainTitle } from './strategies/page-scan.js';
import { logger } from '../logger.js';
import { canonicalHref, logUrl } from '../lib/log-url.js';
import { normalizeTrackerUrl } from '../lib/normalize-url.js';
import { EgressBlockedError, PUBLIC_ONLY, type EgressPolicy } from '../net/egress.js';
import { getEgressProxy, REFUSED_HEADER, type EgressProxySession } from '../net/egress-proxy.js';

// --- hard timeouts -----------------------------------------------------------
// One wedged page or an unresponsive Chromium must never hang a scrape — or the
// event loop behind it — indefinitely. goto already caps at 30s; these bound
// everything else: the post-goto waits, page.content(), and (the real footgun)
// context/browser teardown, which can block forever on a dead browser. This is
// the failure mode that took price-tracker down: a hung Amazon scrape froze the
// worker, the HTTP server stopped accepting connections, and headless-Chrome
// processes leaked for days.
export const SCRAPE_HARD_TIMEOUT_MS = 60_000;
const CONTEXT_CLOSE_TIMEOUT_MS = 10_000;
const BROWSER_CLOSE_TIMEOUT_MS = 10_000;
export const PAGE_DEFAULT_TIMEOUT_MS = 20_000;

/** The longest page the app reads, in characters. */
export const MAX_PAGE_LENGTH = 10_000_000;

export class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Race a promise against a wall-clock deadline. Rejects with TimeoutError if
 * `p` hasn't settled within `ms`; always clears the timer so a settled promise
 * never leaks a pending timeout.
 */
export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(label, ms)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let browser: Browser | null = null;
// The launch in progress, if any: every caller that finds no browser waits
// on this one, so two scrapes starting at once (maxConcurrentScrapes) share
// one Chromium instead of each launching one and leaking the first.
let launching: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  if (browser && browser.isConnected()) return browser;
  if (!launching) {
    launching = launchBrowser().then(
      b => { browser = b; return b; },
    ).finally(() => {
      // Settled either way: a failed launch is tried afresh by the next caller.
      launching = null;
    });
  }
  return launching;
}

function launchBrowser(): Promise<Browser> {
  logger.info('Launching Playwright browser');
  return chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      // Some retailers (notably Best Buy) trigger ERR_HTTP2_PROTOCOL_ERROR
      // with Chromium's HTTP/2 implementation. Forcing HTTP/1.1 sidesteps
      // it cleanly. We abort images/fonts/CSS anyway, so the parallelism
      // benefit of HTTP/2 is negligible for scrape workloads.
      '--disable-http2',
      // A store page's scripts get no UDP of their own (WebRTC), so a
      // public-only context's only way out is the egress proxy.
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  });
}

// The egress-proxy session of each public-only context.
const proxySessions = new WeakMap<BrowserContext, EgressProxySession>();
// The browser each context was opened on, so a recycle after its timeout
// closes that browser only (recycleBrowser).
const contextBrowsers = new WeakMap<BrowserContext, Browser>();

/**
 * A fresh context. A public-only one (every non-admin scrape) sends all its
 * connections through the egress proxy, which refuses non-public addresses
 * after resolving them: the page, each redirect hop, and every subresource.
 */
export async function createContext(policy: EgressPolicy = PUBLIC_ONLY): Promise<BrowserContext> {
  const b = await getBrowser();
  const session = policy.allowPrivate ? null : (await getEgressProxy()).session();
  try {
    const context = await b.newContext({
      userAgent: getNextUserAgent(),
      viewport: { width: 1920, height: 1080 },
      locale: 'en-US',
      // A service worker's fetches would still go through the proxy, but
      // nothing a scrape needs comes from one.
      serviceWorkers: 'block',
      ...(session && {
        proxy: { server: session.server, username: session.username, password: session.password },
      }),
    });
    // closeContextSafely ends the session.
    if (session) proxySessions.set(context, session);
    contextBrowsers.set(context, b);
    return context;
  } catch (err) {
    session?.end();
    throw err;
  }
}

/** The address the egress proxy refused for this context's page, if any. */
export function egressRefusal(context: BrowserContext): EgressBlockedError | null {
  return proxySessions.get(context)?.refused() ?? null;
}

/** Close a context, bounded — a hung close() must not become the new hang. */
export async function closeContextSafely(context: BrowserContext): Promise<void> {
  try {
    await withTimeout(context.close(), CONTEXT_CLOSE_TIMEOUT_MS, 'context.close');
  } catch (err) {
    logger.warn({ err: String(err) }, 'context.close failed/timed out; leaving it for browser recycle');
  } finally {
    proxySessions.get(context)?.end();
  }
}

/**
 * Discard the browser a timed-out context ran on, so the next scrape
 * launches a fresh one. Called after a hard timeout: that Chromium instance
 * may be wedged and leaking pages/processes, so we stop reusing it. The
 * close is itself bounded.
 *
 * Only that instance, and only while it is still the shared one. Launches
 * are single-flight, so a browser that isn't shared any more was already
 * recycled (another scrape on it timed out: its close is under way or
 * done), closed at shutdown, or gone on its own and replaced; the shared
 * browser is then a newer one, which other scrapes are using and which
 * hasn't timed out, so it stays, and nothing waits on the old one's close
 * again.
 */
export async function recycleBrowser(context: BrowserContext): Promise<void> {
  const b = contextBrowsers.get(context);
  if (!b) {
    // Every context comes from createContext, which records its browser.
    logger.warn('A timed-out scrape ran on a browser that was never recorded; nothing recycled');
    return;
  }
  if (b !== browser) {
    logger.info('A timed-out scrape\'s browser was already recycled, closed or replaced; the current one is kept');
    return;
  }
  // Swap out first so getBrowser() relaunches a clean instance.
  browser = null;
  try {
    await withTimeout(b.close(), BROWSER_CLOSE_TIMEOUT_MS, 'browser.close');
    logger.info('Recycled wedged Playwright browser');
  } catch (err) {
    logger.warn({ err: String(err) }, 'browser recycle close failed/timed out; abandoning instance');
  }
}

export interface FetchResult {
  html: string;
  finalUrl: string;
  /**
   * The page the HTML was read on: finalUrl if the page was still on that
   * page's key when it was read, null if a script had moved it elsewhere
   * (before or during the read), so the read can't name its page.
   * Absent from fetchers that don't report it (then finalUrl).
   */
  readOnUrl?: string | null;
}

/** Told each address the page is seen at, before anything on it is read. It may throw, to end the load. */
export type SeenAt = (address: string) => void;

/** Navigate + extract on a fresh page. The caller owns the context lifecycle
 * (and the hard timeout that bounds this whole operation). */
async function loadPage(context: BrowserContext, url: string, seenAt: SeenAt = () => {}): Promise<FetchResult> {
  const page = await context.newPage();
  page.setDefaultTimeout(PAGE_DEFAULT_TIMEOUT_MS);

  // Block unnecessary resources for speed
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'media', 'font', 'stylesheet'].includes(type)) {
      return route.abort();
    }
    return route.continue();
  });

  let response;
  try {
    // Use 'commit' (just first-byte received) instead of 'domcontentloaded'.
    // Some retailers (notably Best Buy) keep the network busy with bot-detection
    // and analytics scripts well past the actual content load, so domcontentloaded
    // never fires within any reasonable timeout. Price data comes from server-
    // rendered JSON-LD which lands in the initial HTML, so we don't need
    // domcontentloaded — just the response. The post-goto wait below gives
    // dynamic content a chance to render for sites that need it.
    response = await page.goto(url, { waitUntil: 'commit', timeout: 30000 });
  } catch (err) {
    // The page (or a redirect from it) went to an address this user may not
    // reach. Not a network problem, and not worth retrying. Before commit
    // only the navigation chain connects, with one exception: Chromium acts
    // on 103 Early Hints (preload/preconnect) from the site itself. A site
    // can then fail its own tracker this way, but no one else's.
    const refused = egressRefusal(context);
    if (refused) throw refused;
    // Playwright throws on network errors, DNS failures, and timeouts.
    // These are transient — classify as retryable.
    const msg = err instanceof Error ? err.message : String(err);
    const kind = /timeout/i.test(msg) ? 'timeout' : 'network';
    throw new ScrapeError(`Failed to load ${url}: ${msg}`, true, undefined, false, kind);
  }

  seenAt(response?.url() ?? url);

  // Shopify stores share one rate pool: learn them from headers, and turn
  // a Shopify 429 into a pool-wide backoff (ShopifyThrottledError).
  if (response) noteShopifyPageResponse(url, response.status(), response.headers());

  if (response && response.status() >= 400) {
    const status = response.status();
    const headers = response.headers();
    // The proxy's own refusal of a plain-http hop arrives as a response.
    if (status === 403 && headers[REFUSED_HEADER]) {
      throw egressRefusal(context) ?? new EgressBlockedError(new URL(url).hostname, '', 'refused by the egress proxy');
    }
    // Only a Cloudflare error response can be a Cloudflare challenge, so
    // only read those bodies (bounded by the scrape's hard timeout).
    const body = (headers['server'] || '').toLowerCase() === 'cloudflare'
      ? await response.text().catch(() => '')
      : '';
    throw httpErrorFor(url, status, headers, body)!;
  }

  // Wait for JS to render prices. 5s is enough for any retailer to populate
  // dynamic content on top of the server-rendered HTML; longer would dilute
  // happy-path scrape throughput. 'commit' navigation gets us here within
  // ~1s for slow sites, so total page time is bounded at ~6s in practice.
  await page.waitForTimeout(5000);

  // The HTML is read some seconds after the response, and a script may have
  // moved the page since (to another product, or another site). As on the
  // CSS-selector path, the read names the response's page only if the page
  // is still on that page's key, before and after the read; else it names
  // none, and its price counts on no public page. (Keying it on where the
  // page went instead would split a primary seller's prices from its
  // tracker's page, which follows the response URL.)
  const finalUrl = response?.url() ?? url;
  const before = page.url();
  seenAt(before);
  const html = await page.content();
  if (html.length > MAX_PAGE_LENGTH) {
    // As a page that doesn't load: nothing on it is read, so no price either.
    throw new ScrapeError(`Page too long to read (${html.length} characters): ${url}`, false, undefined, false, 'network');
  }
  const after = page.url();
  seenAt(after);
  // By key, like the price's own: a tracking parameter or #fragment a script
  // adds during the read isn't a move.
  const finalKey = normalizeTrackerUrl(finalUrl);
  const stayed = normalizeTrackerUrl(before) === finalKey && normalizeTrackerUrl(after) === finalKey;
  if (!stayed) {
    // `url` is cut to scheme, host and path by the logger; `readOn` isn't
    // one of its URL fields, so it is cut here.
    logger.info({ url: finalUrl, readOn: logUrl(after) }, 'page_moved_before_read');
  }
  const readOnUrl = stayed ? finalUrl : null;

  // Bot-check / captcha detection. Amazon (and some other retailers)
  // occasionally serve an intercept page instead of the real product
  // page — the HTML parses fine but contains no real price data, so
  // every extraction strategy returns null and the caller sees a
  // confusing "Could not extract price" error. Detecting the intercept
  // here and throwing a retryable ScrapeError lets the retry loop in
  // extractPrice() take another pass (usually with a different user
  // agent, since the context is recreated per attempt), which
  // frequently clears the intercept.
  if (isBotCheckPage(html, finalUrl)) {
    throw new ScrapeError(`Bot check / captcha page detected for ${url}`, true, undefined, false, 'captcha');
  }
  return { html, finalUrl, readOnUrl };
}

/**
 * Load a URL and return the rendered HTML and final URL (after redirects).
 * The whole operation is bounded by a hard wall-clock ceiling, and teardown is
 * bounded too, so a wedged page or unresponsive Chromium can never hang the
 * worker (the failure mode that froze the service). A hard timeout surfaces as
 * a retryable ScrapeError and recycles the shared browser.
 *
 * Throws a ScrapeError on failure:
 *   - Network errors / timeouts / hard timeout → retryable
 *   - HTTP 5xx                                 → retryable
 *   - HTTP 4xx                                 → NOT retryable (deterministic)
 *
 * Callers should wrap this in `withRetry()` to actually take advantage of
 * the retryable flag.
 */
export async function fetchPageContent(url: string, policy: EgressPolicy = PUBLIC_ONLY, seenAt?: SeenAt): Promise<FetchResult> {
  // A known Shopify store waits its turn in the shared pool, and isn't loaded
  // at all while the pool backs off (throws ShopifyThrottledError).
  if (isShopifyUrl(url)) await acquireShopifySlot();
  const context = await createContext(policy);
  let hardTimedOut = false;
  try {
    return await withTimeout(loadPage(context, url, seenAt), SCRAPE_HARD_TIMEOUT_MS, `scrape ${url}`);
  } catch (err) {
    if (err instanceof TimeoutError) {
      hardTimedOut = true;
      throw new ScrapeError(
        `Scrape of ${url} exceeded ${SCRAPE_HARD_TIMEOUT_MS}ms hard timeout`,
        true,
        undefined,
        false,
        'timeout',
      );
    }
    throw err;
  } finally {
    await closeContextSafely(context);
    // A hard timeout means the page/browser may be wedged — recycle so a
    // poisoned Chromium can't freeze every future scrape.
    if (hardTimedOut) await recycleBrowser(context);
  }
}

/**
 * The ScrapeError for an HTTP error response, or null below 400.
 *
 *  - Akamai / Cloudflare WAF 403/429 (isRetailerBlock) → 'blocked', and
 *    retailerBlocked so the scheduler parks the seller.
 *  - A Cloudflare challenge on any error status (the `cf-mitigated` header,
 *    or a challenge page body) → 'captcha', shown to the user as blocked.
 *    Cloudflare serves its JS challenge as a 503, which would otherwise read
 *    as a server outage.
 *  - Other 4xx → by status (404/410 gone, 403/429 blocked, else network).
 *    Deterministic, so not retried.
 *  - Other 5xx → 'network', retried (server errors may clear up).
 */
export function httpErrorFor(
  url: string,
  status: number,
  headers: Record<string, string>,
  body: string = '',
): ScrapeError | null {
  if (status < 400) return null;
  url = canonicalHref(url); // quoted below; see lib/log-url.ts
  if (isRetailerBlock(status, headers)) {
    return new ScrapeError(`Retailer WAF blocked request to ${url} (HTTP ${status})`, false, status, true, 'blocked');
  }
  if (headers['cf-mitigated'] || isCloudflareChallenge(body)) {
    // Same retry rule as before by status: 5xx retried, 4xx not.
    return new ScrapeError(
      `Bot check / challenge page (HTTP ${status}) for ${url}`, status >= 500, status, false, 'captcha',
    );
  }
  if (status < 500) {
    return new ScrapeError(`HTTP ${status} from ${url}`, false, status, false, failureKindForHttpStatus(status));
  }
  return new ScrapeError(`HTTP ${status} from ${url}`, true, status, false, 'network');
}

/**
 * Cloudflare's challenge and block pages, by markers only they carry:
 * the managed-challenge interstitial title ("Just a moment..."), the block
 * page title ("Attention Required! | Cloudflare"), the solver config
 * object, and the challenge orchestrator path. Exact titles only, so a
 * product named "Just a Moment Coffee Mug" doesn't trip it. NOT the bare
 * /cdn-cgi/challenge-platform/ prefix: Cloudflare's bot management also
 * injects /cdn-cgi/challenge-platform/scripts/jsd/main.js into ordinary
 * pages.
 */
export function isCloudflareChallenge(html: string): boolean {
  if (!html) return false;
  const title = plainTitle(html);
  if (/^\s*just a moment(\.\.\.|…)?\s*$/i.test(title)) return true;
  if (/^\s*attention required!?\s*\|\s*cloudflare\s*$/i.test(title)) return true;
  const head = html.slice(0, 20000);
  if (/window\._cf_chl_opt\b/.test(head)) return true;
  if (/\/cdn-cgi\/challenge-platform\/h\/[a-z]\/orchestrate\/chl_page\//i.test(head)) return true;
  return false;
}

/**
 * Heuristic bot-check detection. Tuned to minimize false positives: we
 * only flag pages whose title OR final URL strongly suggests an intercept,
 * not anything that merely contains the word "robot" somewhere in product
 * copy. The final URL check catches Amazon's /errors/validateCaptcha
 * redirects even when the rendered page body looks normal.
 */
export function isBotCheckPage(html: string, finalUrl: string): boolean {
  // URL-based signals are the most reliable
  if (/\/errors\/validateCaptcha/i.test(finalUrl)) return true;
  if (/\/ap\/cvf\/request/i.test(finalUrl)) return true;

  // Title-based signals. Amazon's bot-check title is literally
  // "Amazon.com" with a short body like "Enter the characters you see
  // below". Extract the title and check for known intercept phrases.
  const title = plainTitle(html);
  if (/robot check/i.test(title)) return true;
  // Walmart's press-and-hold / PerimeterX intercept renders a title of
  // exactly "Robot or human?". Confirmed via canary sweep 2026-04-18 —
  // see server/src/scraper/strategies/__fixtures__/walmart-bot-check.html.
  if (/^\s*robot or human\??\s*$/i.test(title)) return true;
  // Cloudflare challenge served with a 2xx (the error-status case is in
  // httpErrorFor).
  if (isCloudflareChallenge(html)) return true;
  if (/sorry,?\s*we just need to make sure/i.test(html.slice(0, 5000))) return true;
  if (/enter the characters you see below/i.test(html.slice(0, 5000))) return true;
  if (/to discuss automated access to amazon data/i.test(html.slice(0, 10000))) return true;

  // Suspiciously short HTML (under ~3KB) from a known retailer domain is
  // almost always a bot intercept or error page, not a real product listing.
  try {
    const host = new URL(finalUrl).hostname;
    if (/(amazon|walmart|target|bestbuy|newegg)\./i.test(host) && html.length < 3000) {
      return true;
    }
  } catch {
    // invalid URL, don't block on it
  }

  return false;
}

/**
 * Detect a retailer-WAF blanket block based on the response headers.
 * Currently triggered by:
 *  - Akamai Bot Manager (Server: AkamaiGHost on a 4xx) — what Home Depot
 *    and Best Buy use to filter homelab-IP traffic at the edge.
 *  - Cloudflare's bot mitigation (Server: cloudflare + 403). Less precise
 *    on its own because some legitimate Cloudflare-fronted product pages
 *    return 403 for other reasons (e.g., region locks), but in
 *    combination with the status check it's a reasonable proxy.
 *
 * Conservative on purpose: anything we mis-classify as a retailer-block
 * gets a less-useful UX (the seller silently goes to 'blocked' instead
 * of an error alert), so we only flag the patterns we've actually
 * observed in production scrapes.
 */
export function isRetailerBlock(status: number, headers: Record<string, string>): boolean {
  if (status !== 403 && status !== 429) return false;
  const server = (headers['server'] || '').toLowerCase();
  if (server.includes('akamaighost')) return true;
  // Cloudflare's challenge / block page surfaces both `server: cloudflare`
  // and a `cf-mitigated` response header. The latter is the strongest
  // signal we're being filtered by their bot management, not just hitting
  // a generic 403 on a CF-fronted site.
  if (server === 'cloudflare' && headers['cf-mitigated']) return true;
  return false;
}

export async function closeBrowser(): Promise<void> {
  // A launch still under way would otherwise land after this and stay open.
  if (launching) {
    await launching.catch(err => {
      logger.warn({ err: String(err) }, 'closeBrowser: the launch under way failed; nothing more to close');
    });
  }
  const b = browser;
  browser = null;
  if (!b) return;
  try {
    await withTimeout(b.close(), BROWSER_CLOSE_TIMEOUT_MS, 'browser.close');
    logger.info('Browser closed');
  } catch (err) {
    logger.warn({ err: String(err) }, 'closeBrowser timed out; abandoning instance');
  }
}
