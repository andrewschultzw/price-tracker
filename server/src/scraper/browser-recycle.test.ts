import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Each launch is a new fake Chromium. A page whose address has "wedge" in it
// never answers; any other answers at once.
const launched: { close: ReturnType<typeof vi.fn>; disconnect(): void }[] = [];
function fakeBrowser() {
  const page = {
    setDefaultTimeout: vi.fn(),
    route: vi.fn(),
    goto: vi.fn((url: string) => url.includes('wedge')
      ? new Promise(() => {})
      : Promise.resolve({ status: () => 200, headers: () => ({}), url: () => url })),
    waitForTimeout: vi.fn(),
    content: vi.fn().mockResolvedValue('<html><body>ok</body></html>'),
    url: vi.fn(() => 'https://ok.example/item'),
  };
  let connected = true;
  const b = {
    isConnected: () => connected,
    newContext: async () => ({ newPage: async () => page, close: vi.fn().mockResolvedValue(undefined) }),
    close: vi.fn(async () => { connected = false; }),
    // Chromium gone on its own (a crash): the next scrape relaunches.
    disconnect: () => { connected = false; },
  };
  launched.push(b);
  return b;
}
vi.mock('playwright', () => ({ chromium: { launch: async () => fakeBrowser() } }));

import { closeBrowser, fetchPageContent, SCRAPE_HARD_TIMEOUT_MS } from './browser.js';
import { ADMIN_POLICY } from '../net/egress.js';

describe('a recycle after a hard timeout closes only the browser that timed out', () => {
  afterEach(async () => {
    vi.useRealTimers();
    await closeBrowser();
    launched.length = 0;
  });

  it('a second timeout on an already recycled browser leaves the newer one, and the scrape on it, alone', async () => {
    vi.useFakeTimers();
    // Two scrapes on the first browser wedge, a second apart.
    const first = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = fetchPageContent('https://wedge.example/b', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS - 1_000);
    expect(await first).toMatchObject({ kind: 'timeout' });
    expect(launched).toHaveLength(1);
    expect(launched[0].close).toHaveBeenCalled();

    // A third scrape launches a fresh browser and is still using it...
    const third = fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    // ...when the second scrape's own limit runs out.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await second).toMatchObject({ kind: 'timeout' });
    expect(await third).toMatchObject({ html: '<html><body>ok</body></html>' });

    expect(launched).toHaveLength(2);
    expect(launched[1].close).not.toHaveBeenCalled();
  });

  it('a timeout on the current browser still recycles it', async () => {
    vi.useFakeTimers();
    await fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    const wedged = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(await wedged).toMatchObject({ kind: 'timeout' });
    expect(launched).toHaveLength(1);
    expect(launched[0].close).toHaveBeenCalledTimes(1);
    // The next scrape gets a fresh one.
    await fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    expect(launched).toHaveLength(2);
  });

  it('a wedged browser whose close hangs is not used again', async () => {
    vi.useFakeTimers();
    await fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    launched[0].close.mockImplementation(() => new Promise(() => {}));
    const wedged = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    // The hard limit, then the bounded close.
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS + 10_000);
    expect(await wedged).toMatchObject({ kind: 'timeout' });
    await fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    expect(launched).toHaveLength(2);
  });

  it('a browser that went away on its own and was relaunched: a timeout on the old one leaves the new one', async () => {
    vi.useFakeTimers();
    const wedged = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(1_000);
    launched[0].disconnect();
    await fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    expect(launched).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(await wedged).toMatchObject({ kind: 'timeout' });
    expect(launched[1].close).not.toHaveBeenCalled();
  });

  it('a browser left behind by two launches at once is still closed when its scrape times out', async () => {
    vi.useFakeTimers();
    // No browser yet: both scrapes launch one, and only the later is kept.
    const a = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    const b = fetchPageContent('https://wedge.example/b', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(await a).toMatchObject({ kind: 'timeout' });
    expect(await b).toMatchObject({ kind: 'timeout' });
    expect(launched).toHaveLength(2);
    expect(launched[0].close).toHaveBeenCalled();
    expect(launched[1].close).toHaveBeenCalled();
  });
});
