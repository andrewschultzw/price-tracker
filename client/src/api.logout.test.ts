import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getMe, logout, settleRenewal, LOGOUT_RENEWAL_WAIT_MS, LOGOUT_REQUEST_TIMEOUT_MS } from './api';

// Logging out after a renewal started: the renewal's reply must land before
// the logout request, or it would set fresh cookies for the ended session.
// And the logout request itself can't hang forever.

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let finishRenewal: (res: Response) => void;
let sent: string[];
let hangLogout = false;

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const path = String(url).replace(/^\/api/, '');
    sent.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/auth/me') return Promise.resolve(json(401, { error: 'expired' }));
    if (path === '/auth/refresh') return new Promise<Response>(resolve => { finishRenewal = resolve; });
    if (path === '/auth/logout') {
      return new Promise<Response>((resolve, reject) => {
        if (hangLogout) {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('made-up abort'), { name: 'AbortError' })));
        } else resolve(json(200, { success: true }));
      });
    }
    return Promise.resolve(json(404, {}));
  }));
});

afterEach(() => {
  hangLogout = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Start a page-load check that gets a 401 and starts a renewal. */
async function renewalUnderWay() {
  const me = getMe().catch(() => undefined);
  await vi.waitFor(() => expect(sent).toContain('POST /auth/refresh'));
  return { me }; // wrapped, or awaiting this would wait for the check itself
}

describe('settleRenewal', () => {
  it('returns at once when no renewal is under way', async () => {
    await settleRenewal(LOGOUT_RENEWAL_WAIT_MS);
    expect(sent).toEqual([]);
  });

  it("waits for this tab's renewal: the logout request goes out after its reply", async () => {
    const { me } = await renewalUnderWay();
    let settled = false;
    const loggingOut = settleRenewal(LOGOUT_RENEWAL_WAIT_MS).then(() => { settled = true; return logout(); });
    await new Promise(r => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(sent).not.toContain('POST /auth/logout');

    finishRenewal(json(200, { success: true }));
    await loggingOut;
    await me;
    expect(sent.indexOf('POST /auth/logout')).toBeGreaterThan(sent.indexOf('POST /auth/refresh'));
  });

  it('gives up after the wait, with a warning, if the renewal hangs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { me } = await renewalUnderWay();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const waiting = settleRenewal(LOGOUT_RENEWAL_WAIT_MS).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(LOGOUT_RENEWAL_WAIT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('session renewal'));
    finishRenewal(json(200, { success: true }));
    await me; // let the page-load check finish before fetch is restored
  });
});

describe('logout', () => {
  it('a logout request that hangs fails after the time limit (the request is cancelled)', async () => {
    hangLogout = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome: string | undefined;
    const out = logout().then(() => { outcome = 'ok'; }, (err: Error) => { outcome = err.name; });
    await vi.advanceTimersByTimeAsync(LOGOUT_REQUEST_TIMEOUT_MS - 1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await out;
    expect(outcome).toBe('AbortError');
  });

  it('a logout that answers in time succeeds', async () => {
    await expect(logout()).resolves.toEqual({ success: true });
  });
});
