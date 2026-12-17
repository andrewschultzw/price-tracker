import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getTrackers, changePassword } from './api';

// A 403 `password_change_required` (after an admin reset) sends the user to
// the change-password page; nothing else does, and not while already there.

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const REQUIRED = { error: 'You need to choose a new password first', code: 'password_change_required' };

// jsdom cannot navigate, so stand in a plain location and read where the app sent the user.
const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
function at(pathname: string) {
  const start = `http://localhost:3000${pathname}`;
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: { href: start, pathname } });
  return start;
}

let respond: (path: string) => Response;
let sent: { path: string; body?: string }[];

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^\/api/, '');
    sent.push({ path, body: init?.body as string | undefined });
    return respond(path);
  }));
});

afterEach(() => {
  Object.defineProperty(window, 'location', realLocation);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('403 password_change_required', () => {
  it('sends the user to /change-password and still rejects the call', async () => {
    at('/');
    respond = () => json(403, REQUIRED);
    await expect(getTrackers()).rejects.toMatchObject({ status: 403 });
    expect(window.location.href).toBe('/change-password');
  });

  it('does the same after a renewal and retry', async () => {
    at('/settings');
    let renewed = false;
    respond = path => {
      if (path === '/auth/refresh') { renewed = true; return json(200, { success: true }); }
      return renewed ? json(403, REQUIRED) : json(401, { error: 'Invalid or expired token' });
    };
    await expect(getTrackers()).rejects.toMatchObject({ status: 403 });
    expect(window.location.href).toBe('/change-password');
  });

  it('does not navigate while already on /change-password (no reload loop)', async () => {
    const start = at('/change-password');
    respond = () => json(403, REQUIRED);
    await expect(getTrackers()).rejects.toMatchObject({ status: 403 });
    expect(window.location.href).toBe(start);
  });

  it('leaves any other 403 alone', async () => {
    const start = at('/');
    respond = () => json(403, { error: 'Admin access required' });
    await expect(getTrackers()).rejects.toThrow('Admin access required');
    expect(window.location.href).toBe(start);
  });
});

describe('changePassword', () => {
  it('posts the fields the server expects, keys kept by default', async () => {
    at('/settings');
    respond = () => json(200, { success: true, revoked_api_tokens: 0 });
    await expect(changePassword('old-pass-123', 'new-pass-456')).resolves.toEqual({ success: true, revoked_api_tokens: 0 });
    expect(sent).toEqual([{
      path: '/auth/change-password',
      body: JSON.stringify({ current_password: 'old-pass-123', new_password: 'new-pass-456', revoke_api_tokens: false }),
    }]);
  });

  it('renews an expired access cookie and retries once, without navigating', async () => {
    const start = at('/settings');
    let renewed = false;
    respond = path => {
      if (path === '/auth/refresh') { renewed = true; return json(200, { success: true }); }
      return renewed ? json(200, { success: true, revoked_api_tokens: 0 }) : json(401, { error: 'Invalid or expired token' });
    };
    await expect(changePassword('old-pass-123', 'new-pass-456')).resolves.toEqual({ success: true, revoked_api_tokens: 0 });
    expect(sent.map(s => s.path)).toEqual(['/auth/change-password', '/auth/refresh', '/auth/change-password']);
    expect(window.location.href).toBe(start);
  });

  it("surfaces the server's message on a wrong current password, without navigating", async () => {
    const start = at('/settings');
    respond = () => json(400, { error: 'Your current password is not right', code: 'current_password_incorrect' });
    await expect(changePassword('nope', 'new-pass-456', true)).rejects.toThrow('Your current password is not right');
    expect(window.location.href).toBe(start);
  });
});
