import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The shared wishlist's calls: a sign-in that has run out is renewed first,
// or the list isn't shown; the owner is never asked for as a guest.

type Api = typeof import('./api');
type Call = { path: string; init: RequestInit };
let api: Api;
let calls: Call[];
/** What the fake server knows of this browser; a number: /auth/me fails with it. */
let access: 'live' | 'gone' | number;
let renewal: { status: number; body?: unknown };
/** The server's answers for the wishlist, in order; then `{}`. */
let answers: Response[];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const wishlistCalls = () => calls.filter(c => c.path.startsWith('/public/wishlist/'));
const saysSignedIn = (c: Call) => (c.init.headers as Record<string, string>)['X-Signed-In'] === '1';
const NONE = { status: 401, body: { error: 'No refresh token', code: 'no_refresh_token' } };
const ENDED = { status: 401, body: { error: 'Refresh token expired' } };

beforeEach(async () => {
  calls = [];
  access = 'live';
  renewal = { status: 200, body: { success: true } };
  answers = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = String(url).replace(/^\/api/, '');
    calls.push({ path, init });
    if (path === '/auth/me') {
      if (typeof access === 'number') return json(access, {});
      return access === 'live' ? json(200, { id: 1 }) : json(401, { error: 'x' });
    }
    if (path === '/auth/logout') {
      access = 'gone';
      renewal = NONE;
      return json(200, { success: true });
    }
    if (path === '/auth/refresh') {
      if (renewal.status === 200) access = 'live';
      return json(renewal.status, renewal.body ?? {});
    }
    return answers.shift() ?? json(200, {});
  }));
  vi.resetModules();
  api = await import('./api');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('giving up an ended sign-in leaves one that is live after all', async () => {
  await api.forgetEndedSignIn();
  expect(calls.map(c => c.path)).toEqual(['/auth/me']);
});

it.each([429, 502])('giving up an ended sign-in signs nobody out when the check is answered %i', async status => {
  access = status;
  await expect(api.forgetEndedSignIn()).rejects.toThrow();
  access = 'gone';
  renewal = { status };
  await expect(api.forgetEndedSignIn()).rejects.toThrow();
  expect(calls.map(c => c.path)).not.toContain('/auth/logout');
});

const each: [string, () => Promise<unknown>][] = [
  ['reading the list', () => api.getPublicWishlist('wl_x')],
  ['claiming', () => api.claimWishlistItem('wl_x', 7)],
  ['undoing a claim', () => api.unclaimWishlistItem('wl_x', 7, 'wc_x')],
];

describe.each(each)('%s', (_name, call) => {
  it('signed in: the server is told so, and the browser cache is left out', async () => {
    await call();
    expect(wishlistCalls()).toHaveLength(1);
    expect(saysSignedIn(wishlistCalls()[0])).toBe(true);
    expect(wishlistCalls()[0].init).toMatchObject({ cache: 'no-store', credentials: 'include' });
  });

  it('a sign-in that ran out is renewed before the list is asked for', async () => {
    access = 'gone';
    await call();
    expect(calls.map(c => c.path).slice(0, 2)).toEqual(['/auth/me', '/auth/refresh']);
    expect(wishlistCalls()).toHaveLength(1);
    expect(saysSignedIn(wishlistCalls()[0])).toBe(true);
  });

  it('a guest asks as a guest', async () => {
    access = 'gone';
    renewal = NONE;
    await call();
    expect(wishlistCalls()).toHaveLength(1);
    expect(saysSignedIn(wishlistCalls()[0])).toBe(false);
  });

  it('a sign-in that has ended: nothing is asked for, also once its cookies are gone', async () => {
    access = 'gone';
    renewal = ENDED;
    await expect(call()).rejects.toThrow('Your sign-in has run out');
    renewal = NONE;
    await expect(call()).rejects.toThrow('Your sign-in has run out');
    expect(wishlistCalls()).toHaveLength(0);
    // Signed in again: as usual.
    access = 'live';
    await call();
    expect(saysSignedIn(wishlistCalls()[0])).toBe(true);
  });

  it.each([429, 502])('the sign-in check answered %i: nothing is asked for', async status => {
    access = status;
    renewal = NONE;
    await expect(call()).rejects.toThrow();
    expect(wishlistCalls()).toHaveLength(0);
  });

  it('a sign-in that has ended, given up: asked for as a guest', async () => {
    access = 'gone';
    renewal = ENDED;
    await expect(call()).rejects.toMatchObject({ code: api.SIGN_IN_ENDED });
    await api.forgetEndedSignIn();
    await call();
    expect(wishlistCalls().map(saysSignedIn)).toEqual([false]);
  });

  it.each([429, 502])('a renewal answered %i: nothing is asked for', async status => {
    access = 'gone';
    renewal = { status };
    await expect(call()).rejects.toThrow();
    expect(wishlistCalls()).toHaveLength(0);
  });

  it('the sign-in runs out between the check and the call: renewed and asked once more', async () => {
    answers = [json(401, { error: 'x' })];
    await call();
    expect(calls.map(c => c.path)).toContain('/auth/refresh');
    expect(wishlistCalls().map(saysSignedIn)).toEqual([true, true]);
  });

  it('...and if it cannot be renewed, not asked for as a guest', async () => {
    answers = [json(401, { error: 'x' })];
    renewal = NONE;
    await expect(call()).rejects.toThrow('Your sign-in has run out');
    expect(wishlistCalls()).toHaveLength(1);
  });
});
