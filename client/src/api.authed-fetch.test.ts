import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  listApiTokens, createApiToken, revokeApiToken,
  getMyInvites, getMyInviteQuota, createMyInvite, deleteMyInvite,
  getMyWishlist, getWishlistShareToken, rotateWishlistShareTokenApi, setTrackerWishlist,
  getBuyIntent, approveBuyIntent, resolveBuyIntent,
  getTrackerPublicSlug, getTrackers, createTracker,
  type HttpError,
} from './api';

// A fake server: every call is answered by `route`, and each call is recorded.
type Call = { path: string; method: string; body: string | null; headers: unknown; credentials: unknown };
let calls: Call[];
let route: (path: string) => Response | Promise<Response>;
const count = (path: string) => calls.filter(c => c.path === path).length;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const tick = () => new Promise(r => setTimeout(r, 5));

// jsdom cannot navigate, so stand in a plain location and read where the app sent the user.
const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
const START = 'http://localhost:3000/';
const navigated = () => window.location.href !== START;

beforeEach(() => {
  calls = [];
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: { href: START } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({
      path: String(url).replace(/^\/api/, ''),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : null,
      headers: init?.headers,
      credentials: init?.credentials,
    });
    return route(calls[calls.length - 1].path);
  }));
});

afterEach(() => {
  Object.defineProperty(window, 'location', realLocation);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Access token expired: every call is a 401 until a renewal succeeds. After
 * that, `after` answers (a plain 200 by default).
 */
function expiredSession(
  renewal: 200 | 401 | 429 = 200,
  after: (path: string) => Response = () => json(200, {}),
) {
  let renewed = false;
  route = async path => {
    if (path === '/auth/refresh') {
      await tick(); // a real round trip, so parallel callers overlap with it
      renewed = renewal === 200;
      return json(renewal, renewal === 200 ? { success: true } : { error: 'no' });
    }
    if (!renewed) return json(401, { error: 'Invalid or expired token' });
    return after(path);
  };
}

// Every converted helper: the call, the path and method it sends.
const helpers: Array<[string, () => Promise<unknown>, string, string]> = [
  ['listApiTokens', () => listApiTokens(), '/settings/api-tokens', 'GET'],
  ['createApiToken', () => createApiToken('laptop'), '/settings/api-tokens', 'POST'],
  ['revokeApiToken', () => revokeApiToken(4), '/settings/api-tokens/4', 'DELETE'],
  ['getMyInvites', () => getMyInvites(), '/invites', 'GET'],
  ['getMyInviteQuota', () => getMyInviteQuota(), '/invites/quota', 'GET'],
  ['createMyInvite', () => createMyInvite(), '/invites', 'POST'],
  ['deleteMyInvite', () => deleteMyInvite(9), '/invites/9', 'DELETE'],
  ['getMyWishlist', () => getMyWishlist(), '/wishlist/me', 'GET'],
  ['getWishlistShareToken', () => getWishlistShareToken(), '/wishlist/share-token', 'POST'],
  ['rotateWishlistShareTokenApi', () => rotateWishlistShareTokenApi(), '/wishlist/share-token', 'POST'],
  ['setTrackerWishlist', () => setTrackerWishlist(3, true), '/wishlist/items/3', 'PATCH'],
  ['getBuyIntent', () => getBuyIntent('tok'), '/buy/tok', 'GET'],
  ['approveBuyIntent', () => approveBuyIntent('tok'), '/buy/tok/approve', 'POST'],
  ['resolveBuyIntent', () => resolveBuyIntent('tok', 'purchased'), '/buy/tok/resolve', 'POST'],
  ['getTrackerPublicSlug', () => getTrackerPublicSlug(5), '/trackers/5/public-slug', 'GET'],
];

describe('signed-in helpers renew an expired session', () => {
  it.each(helpers)('%s renews once and retries the same request once', async (_name, call, path, method) => {
    expiredSession();
    await call(); // a throw fails the test
    expect(count('/auth/refresh')).toBe(1);
    const sent = calls.filter(c => c.path === path);
    expect(sent).toHaveLength(2);
    // The retry is the same request: same method, body and headers, with the cookie.
    expect(sent[1].method).toBe(method);
    expect(sent[1].body).toBe(sent[0].body);
    expect(sent[1].headers).toEqual(sent[0].headers);
    expect(sent.map(c => c.credentials)).toEqual(['include', 'include']);
    if (sent[0].body !== null) expect(sent[0].headers).toEqual({ 'Content-Type': 'application/json' });
    expect(navigated()).toBe(false);
  });

  it.each(helpers)('%s sends the user to the login page on a second 401', async (_name, call, path) => {
    expiredSession(200, () => json(401, { error: 'Invalid or expired token' }));
    await expect(call()).rejects.toThrow('Session expired');
    expect(window.location.href).toBe('/login');
    expect(count('/auth/refresh')).toBe(1);
    expect(count(path)).toBe(2); // retried once, not again
  });

  it('the login page it sends the user to brings them back to this page (?next=)', async () => {
    Object.defineProperty(window, 'location', {
      configurable: true, writable: true, value: { href: START, pathname: '/buy/made-up-token', search: '?from=push' },
    });
    expiredSession(401);
    await expect(getBuyIntent('made-up-token')).rejects.toThrow('Session expired');
    expect(window.location.href).toBe('/login?next=%2Fbuy%2Fmade-up-token%3Ffrom%3Dpush');
  });

  it('a refused renewal sends the user to the login page without a retry', async () => {
    expiredSession(401);
    await expect(createApiToken('laptop')).rejects.toThrow('Session expired');
    expect(window.location.href).toBe('/login');
    expect(count('/settings/api-tokens')).toBe(1);
  });

  it('a rate-limited renewal is a 429, not a sign-out, and nothing is retried', async () => {
    expiredSession(429);
    const err: HttpError = await approveBuyIntent('tok').then(
      () => { throw new Error('expected a rejection'); },
      e => e as HttpError,
    );
    expect(err.status).toBe(429);
    expect(navigated()).toBe(false);
    expect(count('/buy/tok/approve')).toBe(1);
  });

  // L1: a renewal that never got the app's answer says nothing about the
  // session, so the user stays signed in and can try again.
  it.each([
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a proxy answers 502 (a deploy)', () => Promise.resolve(json(502, { error: 'Bad gateway' }))],
    // Only a 401 from /auth/refresh means signed out; any other refusal is not one.
    ['something in front of the app answers 403', () => Promise.resolve(json(403, { error: 'Forbidden' }))],
  ])('when %s during a renewal: an error, no sign-out, no retry; the next call renews', async (_label, failure) => {
    let down = true;
    expiredSession();
    const answer = route;
    route = path => (path === '/auth/refresh' && down ? failure() : answer(path));

    await expect(approveBuyIntent('tok')).rejects.toThrow("Couldn't reach the server to renew your session");
    expect(navigated()).toBe(false);
    expect(count('/buy/tok/approve')).toBe(1);

    down = false;
    await approveBuyIntent('tok');
    expect(navigated()).toBe(false);
    expect(count('/auth/refresh')).toBe(2);
    expect(count('/buy/tok/approve')).toBe(3);
  });

  it('two converted helpers that get a 401 at the same time share one renewal', async () => {
    expiredSession(200, path => json(200, path === '/invites' ? [] : [{ id: 1 }]));
    const [tokens, invites] = await Promise.all([listApiTokens(), getMyInvites()]);
    expect(tokens).toEqual([{ id: 1 }]);
    expect(invites).toEqual([]);
    expect(count('/auth/refresh')).toBe(1);
    expect(count('/settings/api-tokens')).toBe(2);
    expect(count('/invites')).toBe(2);
  });

  it('a converted helper and a request() call share one renewal too', async () => {
    expiredSession(200, path => json(200, path === '/trackers' ? [] : { items: [], count: 0 }));
    await Promise.all([getMyWishlist(), getTrackers()]);
    expect(count('/auth/refresh')).toBe(1);
  });

  it('a request() write sends JSON with the cookie, and its retry sends the same', async () => {
    expiredSession(200, () => json(200, { id: 1 }));
    await createTracker({ name: 'Made-up Kettle', url: 'https://example.test/kettle' });
    const sent = calls.filter(c => c.path === '/trackers');
    expect(sent).toHaveLength(2);
    for (const c of sent) {
      expect(c.method).toBe('POST');
      expect(c.headers).toEqual({ 'Content-Type': 'application/json' });
      expect(c.credentials).toBe('include');
      expect(JSON.parse(c.body ?? 'null')).toMatchObject({ name: 'Made-up Kettle' });
    }
    expect(sent[1].body).toBe(sent[0].body);
  });

  it('a live session makes one call and no renewal', async () => {
    route = () => json(200, []);
    await listApiTokens();
    expect(calls.map(c => c.path)).toEqual(['/settings/api-tokens']);
  });
});

describe('helpers keep their own status handling after a renewal', () => {
  it('getBuyIntent: a 404 is NOT_FOUND', async () => {
    expiredSession(200, () => json(404, { error: 'Not found' }));
    await expect(getBuyIntent('tok')).rejects.toThrow('NOT_FOUND');
    expect(navigated()).toBe(false);
  });

  it('resolveBuyIntent: sends the price paid with "purchased" only; a failure carries its status', async () => {
    route = async () => json(200, {});
    await resolveBuyIntent('tok', 'purchased', 47.25);
    await resolveBuyIntent('tok', 'purchased');
    await resolveBuyIntent('tok', 'not_completed', 47.25);
    expect(calls.map(c => JSON.parse(c.body!))).toEqual([
      { outcome: 'purchased', purchase_price: 47.25 },
      { outcome: 'purchased' },
      { outcome: 'not_completed' },
    ]);
    route = async () => json(409, { error: 'intent state changed; please reload' });
    await expect(resolveBuyIntent('tok', 'purchased', 1)).rejects.toMatchObject({ status: 409 });
    await expect(approveBuyIntent('tok')).rejects.toMatchObject({ status: 409 });
  });

  it('createMyInvite: a 429 from the route is QUOTA_REACHED', async () => {
    expiredSession(200, () => json(429, { error: 'Quota reached' }));
    await expect(createMyInvite()).rejects.toThrow('QUOTA_REACHED');
  });

  it('getTrackerPublicSlug: the slug, or null when there is no public page', async () => {
    route = () => json(200, { slug: 'made-up-widget' });
    await expect(getTrackerPublicSlug(5)).resolves.toBe('made-up-widget');
    route = () => json(404, { error: 'No public page' });
    await expect(getTrackerPublicSlug(5)).resolves.toBeNull();
    route = () => json(500, { error: 'boom' });
    await expect(getTrackerPublicSlug(5)).rejects.toThrow('getTrackerPublicSlug failed: 500');
  });
});
