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
// How each launch goes: by default a short wait (as a real launch takes a
// while), then a fresh fake.
const launch = vi.fn(async () => {
  await new Promise(r => setTimeout(r, 5));
  return fakeBrowser();
});
vi.mock('playwright', () => ({ chromium: { launch: () => launch() } }));

import { closeBrowser, fetchPageContent, SCRAPE_HARD_TIMEOUT_MS } from './browser.js';
import { ADMIN_POLICY } from '../net/egress.js';

afterEach(async () => {
  vi.useRealTimers();
  await closeBrowser();
  launched.length = 0;
  launch.mockClear();
});

describe('one browser at a time', () => {
  it('two scrapes that start together share one launch', async () => {
    const [a, b] = await Promise.all([
      fetchPageContent('https://ok.example/a', ADMIN_POLICY),
      fetchPageContent('https://ok.example/b', ADMIN_POLICY),
    ]);
    expect(a.html).toContain('ok');
    expect(b.html).toContain('ok');
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launched).toHaveLength(1);
  });

  it('a failed launch is not kept: the next scrape launches again', async () => {
    launch.mockRejectedValueOnce(new Error('made-up launch failure'));
    await expect(fetchPageContent('https://ok.example/a', ADMIN_POLICY)).rejects.toThrow('made-up launch failure');
    await fetchPageContent('https://ok.example/b', ADMIN_POLICY);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launched).toHaveLength(1);
  });

  it('closeBrowser closes every browser launched, a launch still under way included', async () => {
    await Promise.all([
      fetchPageContent('https://ok.example/a', ADMIN_POLICY),
      fetchPageContent('https://ok.example/b', ADMIN_POLICY),
    ]);
    await closeBrowser();
    expect(launched.map(b => b.close.mock.calls.length)).toEqual([1]);

    // Shutdown while a launch is still going: that browser is closed too.
    const late = fetchPageContent('https://ok.example/c', ADMIN_POLICY);
    await closeBrowser();
    await late.catch(() => {});
    expect(launched).toHaveLength(2);
    expect(launched.map(b => b.close.mock.calls.length)).toEqual([1, 1]);
  });
});

describe('a recycle after a hard timeout closes only the browser that timed out', () => {
  it('a second timeout on an already recycled browser leaves the newer one, and the scrape on it, alone', async () => {
    vi.useFakeTimers();
    // Two scrapes on the first browser wedge, a second apart.
    const first = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = fetchPageContent('https://wedge.example/b', ADMIN_POLICY).catch(e => e);
    // (The first scrape's limit started once its launch, 5 ms, was done.)
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS - 1_000 + 10);
    expect(await first).toMatchObject({ kind: 'timeout' });
    expect(launched).toHaveLength(1);
    expect(launched[0].close).toHaveBeenCalledTimes(1);

    // A third scrape launches a fresh browser and is still using it...
    const third = fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    // ...when the second scrape's own limit runs out.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await second).toMatchObject({ kind: 'timeout' });
    expect(await third).toMatchObject({ html: '<html><body>ok</body></html>' });

    expect(launched).toHaveLength(2);
    expect(launched[0].close).toHaveBeenCalledTimes(1);
    expect(launched[1].close).not.toHaveBeenCalled();
  });

  it('a timeout on the current browser still recycles it', async () => {
    vi.useFakeTimers();
    const ok = fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    await vi.advanceTimersByTimeAsync(10);
    await ok;
    const wedged = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(await wedged).toMatchObject({ kind: 'timeout' });
    expect(launched).toHaveLength(1);
    expect(launched[0].close).toHaveBeenCalledTimes(1);
    // The next scrape gets a fresh one.
    const next = fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    await vi.advanceTimersByTimeAsync(10);
    await next;
    expect(launched).toHaveLength(2);
  });

  it('a wedged browser whose close hangs is not used again, and a later timeout on it does not wait on its close', async () => {
    vi.useFakeTimers();
    const ok = fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    await vi.advanceTimersByTimeAsync(10);
    await ok;
    launched[0].close.mockImplementation(() => new Promise(() => {}));
    const first = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(1_000);
    let secondDone = false;
    const second = fetchPageContent('https://wedge.example/b', ADMIN_POLICY).catch(e => e).finally(() => { secondDone = true; });
    // First times out and its close hangs (bounded at 10 s); second times out 1 s later.
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(secondDone).toBe(true);
    expect(await second).toMatchObject({ kind: 'timeout' });
    expect(launched[0].close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toMatchObject({ kind: 'timeout' });
    // The next scrape launches a fresh one.
    const next = fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    await vi.advanceTimersByTimeAsync(10);
    await next;
    expect(launched).toHaveLength(2);
  });

  it('a browser that went away on its own and was relaunched: a timeout on the old one leaves the new one', async () => {
    vi.useFakeTimers();
    const wedged = fetchPageContent('https://wedge.example/a', ADMIN_POLICY).catch(e => e);
    await vi.advanceTimersByTimeAsync(1_000);
    launched[0].disconnect();
    const ok = fetchPageContent('https://ok.example/item', ADMIN_POLICY);
    await vi.advanceTimersByTimeAsync(10);
    await ok;
    expect(launched).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SCRAPE_HARD_TIMEOUT_MS);
    expect(await wedged).toMatchObject({ kind: 'timeout' });
    expect(launched[1].close).not.toHaveBeenCalled();
  });
});
