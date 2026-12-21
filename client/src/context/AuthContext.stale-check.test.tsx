import { StrictMode } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { AuthProvider, useAuth } from './AuthContext';
import * as api from '../api';
import type { User } from '../types';

// A slow page-load sign-in check that ends after someone signed in on this
// page meanwhile must not undo that sign-in.
vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, getSetupStatus: vi.fn(), getMe: vi.fn(), login: vi.fn() };
});
vi.mock('../lib/web-push', () => ({
  dropOtherUsersSubscription: vi.fn(async () => {}),
  unsubscribePush: vi.fn(async () => {}),
  LOGOUT_DEVICE_DELETE_TIMEOUT_MS: 10,
}));

const user = (id: number, name: string): User => ({
  id, email: `${name.toLowerCase()}@example.test`, display_name: name, role: 'user', is_active: 1,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});
const pat = user(1, 'Pat');
const sam = user(2, 'Sam');
const httpError = (status: number) => Object.assign(new Error('x'), { status });

function Probe() {
  const auth = useAuth();
  return (
    <div>
      <p data-testid="state">
        {auth.loading ? 'loading' : 'loaded'}|{auth.user?.display_name ?? 'nobody'}|{auth.serverUnreachable ? 'unreachable' : 'ok'}|{auth.needsSetup ? 'setup' : 'no-setup'}
      </p>
      <button onClick={() => { void auth.login('pat@example.test', 'made-up-password'); }}>sign in</button>
      <button onClick={() => auth.setUser(pat)}>signed up</button>
    </div>
  );
}
const state = () => screen.getByTestId('state').textContent;

// getMe answers only when the test says so.
let answerMe: { resolve: (u: User) => void; reject: (e: unknown) => void };
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false, hasSetupToken: false });
  vi.mocked(api.getMe).mockImplementation(() => new Promise<User>((resolve, reject) => { answerMe = { resolve, reject }; }));
  vi.mocked(api.login).mockResolvedValue(pat);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(api.getMe).mockReset();
  vi.mocked(api.getSetupStatus).mockReset();
  vi.mocked(api.login).mockReset();
});

async function signInWhileChecking(how: 'sign in' | 'signed up') {
  render(<AuthProvider><Probe /></AuthProvider>);
  await vi.waitFor(() => expect(api.getMe).toHaveBeenCalled());
  expect(state()).toBe('loading|nobody|ok|no-setup');
  fireEvent.click(screen.getByRole('button', { name: how }));
  await vi.waitFor(() => expect(state()).toBe('loaded|Pat|ok|no-setup'));
}

describe('a page-load check overtaken by a sign-in', () => {
  it.each(['sign in', 'signed up'] as const)('after "%s": a refused check does not sign the user out', async how => {
    await signInWhileChecking(how);
    await act(async () => answerMe.reject(httpError(401)));
    expect(state()).toBe('loaded|Pat|ok|no-setup');
  });

  it.each(['sign in', 'signed up'] as const)('after "%s": a check that could not reach the server shows no retry panel', async how => {
    await signInWhileChecking(how);
    await act(async () => answerMe.reject(new TypeError('Failed to fetch')));
    expect(state()).toBe('loaded|Pat|ok|no-setup');
    expect(console.error).not.toHaveBeenCalled();
  });

  it('a check that finds the old session does not replace the new user', async () => {
    await signInWhileChecking('sign in');
    await act(async () => answerMe.resolve(sam));
    expect(state()).toBe('loaded|Pat|ok|no-setup');
  });

  it('a setup-status reply that ends after the sign-in is dropped too', async () => {
    let answerSetup!: (s: { needsSetup: boolean; hasSetupToken: boolean }) => void;
    vi.mocked(api.getSetupStatus).mockImplementationOnce(() => new Promise(r => { answerSetup = r; }));
    render(<AuthProvider><Probe /></AuthProvider>);
    await vi.waitFor(() => expect(api.getSetupStatus).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'sign in' }));
    await vi.waitFor(() => expect(state()).toBe('loaded|Pat|ok|no-setup'));
    await act(async () => answerSetup({ needsSetup: true, hasSetupToken: false }));
    expect(state()).toBe('loaded|Pat|ok|no-setup');
    expect(api.getMe).not.toHaveBeenCalled();
  });
});

describe('a page-load check overtaken by a newer check', () => {
  it('the older check ending first neither ends the loading state nor decides who is signed in', async () => {
    // StrictMode runs the page-load effect twice, so two checks overlap.
    type Setup = { needsSetup: boolean; hasSetupToken: boolean };
    const setups: Array<(s: Setup) => void> = [];
    vi.mocked(api.getSetupStatus).mockImplementation(() => new Promise<Setup>(r => { setups.push(r); }));
    render(<StrictMode><AuthProvider><Probe /></AuthProvider></StrictMode>);
    await vi.waitFor(() => expect(setups).toHaveLength(2));

    // The older check ends (it would say "needs setup"): dropped, still loading.
    await act(async () => setups[0]({ needsSetup: true, hasSetupToken: false }));
    expect(state()).toBe('loading|nobody|ok|no-setup');

    // The newer check decides.
    await act(async () => setups[1]({ needsSetup: false, hasSetupToken: false }));
    await vi.waitFor(() => expect(api.getMe).toHaveBeenCalledTimes(1));
    expect(state()).toBe('loading|nobody|ok|no-setup');
    await act(async () => answerMe.resolve(sam));
    expect(state()).toBe('loaded|Sam|ok|no-setup');
  });
});

describe('a page-load check nobody overtook (controls)', () => {
  it('a refused check still means signed out', async () => {
    render(<AuthProvider><Probe /></AuthProvider>);
    await vi.waitFor(() => expect(api.getMe).toHaveBeenCalled());
    await act(async () => answerMe.reject(httpError(401)));
    expect(state()).toBe('loaded|nobody|ok|no-setup');
  });

  it('a check that could not reach the server still offers a retry', async () => {
    render(<AuthProvider><Probe /></AuthProvider>);
    await vi.waitFor(() => expect(api.getMe).toHaveBeenCalled());
    await act(async () => answerMe.reject(new TypeError('Failed to fetch')));
    expect(state()).toBe('loaded|nobody|unreachable|no-setup');
  });

  it('a check that works still signs the user in', async () => {
    render(<AuthProvider><Probe /></AuthProvider>);
    await vi.waitFor(() => expect(api.getMe).toHaveBeenCalled());
    await act(async () => answerMe.resolve(sam));
    expect(state()).toBe('loaded|Sam|ok|no-setup');
  });

  it('a first run that needs setup still says so', async () => {
    vi.mocked(api.getSetupStatus).mockResolvedValueOnce({ needsSetup: true, hasSetupToken: false });
    render(<AuthProvider><Probe /></AuthProvider>);
    await vi.waitFor(() => expect(state()).toBe('loaded|nobody|ok|setup'));
  });
});
