import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getMe, getTrackers, getSettings, isSessionUnknown } from './api';

// A fake server: every call is answered by `route`, and each path's calls are counted.
let calls: string[];
let route: (path: string) => Response | Promise<Response>;
const count = (path: string) => calls.filter(p => p === path).length;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const tick = () => new Promise(r => setTimeout(r, 5));

// jsdom cannot navigate, so stand in a plain location and read where the app sent the user.
const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
const START = 'http://localhost:3000/';
const navigated = () => window.location.href !== START;
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  calls = [];
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: { href: START } });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = String(url).replace(/^\/api/, '');
    calls.push(path);
    return route(path);
  }));
});

afterEach(() => {
  Object.defineProperty(window, 'location', realLocation);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Access token expired: every call is a 401 until one renewal succeeds. */
function expiredSession(renewalOk = true) {
  let renewed = false;
  route = async path => {
    if (path === '/auth/refresh') {
      await tick(); // a real round trip, so parallel callers overlap with it
      renewed = renewalOk;
      return json(renewalOk ? 200 : 401, renewalOk ? { success: true } : { error: 'Invalid refresh token' });
    }
    if (!renewed) return json(401, { error: 'Unauthorized' });
    if (path === '/auth/me') return json(200, { id: 1, email: 'pat@example.test' });
    return json(200, path === '/trackers' ? [] : {});
  };
}

describe('session renewal', () => {
  it('parallel requests that all get a 401 share one renewal, and all succeed', async () => {
    expiredSession();
    const results = await Promise.all([getTrackers(), getSettings(), getTrackers(), getMe()]);
    expect(results[0]).toEqual([]);
    expect(results[3]).toMatchObject({ id: 1 });
    expect(count('/auth/refresh')).toBe(1);
    expect(navigated()).toBe(false);
  });

  it('a page opened after the access token expired renews instead of showing the login page', async () => {
    expiredSession();
    await expect(getMe()).resolves.toMatchObject({ id: 1 });
    expect(count('/auth/refresh')).toBe(1);
    expect(count('/auth/me')).toBe(2);
  });

  it('when renewal fails, the "who am I?" check reports signed-out without redirecting', async () => {
    expiredSession(false);
    await expect(getMe()).rejects.toThrow('Unauthorized');
    expect(count('/auth/refresh')).toBe(1);
    expect(navigated()).toBe(false);
  });

  it('when renewal fails, an app request still sends the user to the login page', async () => {
    expiredSession(false);
    await expect(getTrackers()).rejects.toThrow('Session expired');
    expect(window.location.href).toBe('/login');
  });

  it('a network error during renewal is logged, and getMe reports it as unknown, not signed out', async () => {
    route = async path => {
      if (path === '/auth/refresh') throw new TypeError('Failed to fetch');
      return json(401, { error: 'Unauthorized' });
    };
    const err = await getMe().then(() => { throw new Error('expected a rejection'); }, e => e);
    expect(String(err)).toContain("Couldn't reach the server to renew your session");
    expect(isSessionUnknown(err)).toBe(true);
    expect(consoleError).toHaveBeenCalledWith('Session renewal failed', expect.any(TypeError));
  });

  it('a refused renewal: getMe throws the 401, which means signed out', async () => {
    route = async path => json(401, { error: path === '/auth/refresh' ? 'No refresh token' : 'Unauthorized' });
    const err = await getMe().then(() => { throw new Error('expected a rejection'); }, e => e);
    expect(err).toMatchObject({ status: 401, message: 'Unauthorized' });
    expect(isSessionUnknown(err)).toBe(false);
  });

  it.each([
    ['a 502 from the renewal', 502],
    ['a 429 from the renewal', 429],
  ])('%s: getMe reports it as unknown', async (_label, status) => {
    route = async path => path === '/auth/refresh' ? json(status, { error: 'x' }) : json(401, { error: 'Unauthorized' });
    const err = await getMe().then(() => { throw new Error('expected a rejection'); }, e => e);
    expect(isSessionUnknown(err)).toBe(true);
  });

  it('a rate-limited renewal (429) does not send the user to the login page', async () => {
    route = async path => path === '/auth/refresh'
      ? json(429, { error: 'Too many requests, please try again shortly' })
      : json(401, { error: 'Unauthorized' });
    await expect(getTrackers()).rejects.toMatchObject({ status: 429 });
    expect(navigated()).toBe(false);
  });

  it('a later expiry starts a fresh renewal', async () => {
    expiredSession();
    await getTrackers();
    expiredSession();
    await getTrackers();
    expect(count('/auth/refresh')).toBe(2);
  });
});
