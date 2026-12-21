import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import Login from './pages/Login';
import Register from './pages/Register';
import Setup from './pages/Setup';
import * as api from './api';
import type { User } from './types';

// The page-load sign-in check, and the way back after signing in. Only the
// calls these pages make are mocked; isSessionUnknown is the real one.
vi.mock('./api', async importOriginal => {
  const actual = await importOriginal<typeof import('./api')>();
  return { ...actual, getSetupStatus: vi.fn(), getMe: vi.fn(), login: vi.fn(), logout: vi.fn(), register: vi.fn() };
});

const pat: User = {
  id: 1, email: 'pat@example.test', display_name: 'Pat', role: 'user', is_active: 1,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const httpError = (status: number, message = 'x') => Object.assign(new Error(message), { status });

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.pathname}{location.search}</div>;
}

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<><Login /><Where /></>} />
          <Route path="*" element={<><ProtectedRoute><p>Signed-in page</p></ProtectedRoute><Where /></>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false, hasSetupToken: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(api.getMe).mockReset();
  vi.mocked(api.getSetupStatus).mockReset();
  vi.mocked(api.login).mockReset();
});

describe('a page load that cannot tell who is signed in', () => {
  it.each([
    ['the network fails', () => new TypeError('Failed to fetch')],
    ['the renewal could not reach the server', () => new Error("Couldn't reach the server to renew your session.")],
    ['a 502', () => httpError(502)],
    ['a plain 500', () => httpError(500)],
    ['a 408 (request timeout)', () => httpError(408)],
    ['a rate limit', () => httpError(429)],
  ])('when %s: offers to try again, not the login page', async (_label, err) => {
    vi.mocked(api.getMe).mockRejectedValueOnce(err()).mockResolvedValueOnce(pat);
    renderAt('/buy/made-up-token');
    expect(await screen.findByText("Couldn't check whether you're signed in.")).toBeTruthy();
    expect(screen.getByTestId('where').textContent).not.toContain('/login');

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByText('Signed-in page')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/buy/made-up-token');
    expect(api.getMe).toHaveBeenCalledTimes(2);
  });

  it('announces the text only, and keeps focus on Try again through a failed retry', async () => {
    let fail!: (e: Error) => void;
    vi.mocked(api.getMe)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    renderAt('/settings');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't check whether you're signed in.");
    expect(alert.querySelector('button')).toBeNull();
    const first = screen.getByRole('button', { name: /try again/i });
    // The panel focuses its button in an effect, which React runs in a later
    // task than the one that shows the alert, and findByRole can return
    // before it (which comes first depends on load): wait for it, as for the
    // retry below.
    await waitFor(() => expect(document.activeElement).toBe(first));

    fireEvent.click(first);
    await waitFor(() => expect(screen.queryByRole('button', { name: /try again/i })).toBeNull());
    fail(new TypeError('Failed to fetch'));
    const again = await screen.findByRole('button', { name: /try again/i });
    await waitFor(() => expect(document.activeElement).toBe(again));
  });

  it('takes no focus from anything that has it', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const elsewhere = document.createElement('input');
    document.body.appendChild(elsewhere);
    try {
      elsewhere.focus();
      renderAt('/settings');
      await screen.findByRole('button', { name: /try again/i });
      // The panel's focus effect can run just after the button appears: give
      // it time, so a late grab fails here too.
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it('also when the setup check itself fails', async () => {
    vi.mocked(api.getSetupStatus).mockRejectedValueOnce(httpError(503));
    renderAt('/settings');
    expect(await screen.findByText("Couldn't check whether you're signed in.")).toBeTruthy();
  });

  it('a retry that finds the session ended goes to the login page', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(httpError(401));
    renderAt('/settings');
    fireEvent.click(await screen.findByRole('button', { name: /try again/i }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/login'));
    expect(screen.queryByText("Couldn't check whether you're signed in.")).toBeNull();
  });

  it('signing in after a failed check, then logging out, shows the login page (the flag is cleared)', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.mocked(api.login).mockResolvedValueOnce(pat);
    vi.mocked(api.logout).mockResolvedValueOnce({ success: true });
    function SignInThenOut() {
      const auth = useAuth();
      return (
        <>
          <button onClick={() => { void auth.login('pat@example.test', 'made-up-pass-1'); }}>in</button>
          <button onClick={() => { void auth.logout(); }}>out</button>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <AuthProvider>
          <SignInThenOut />
          <Routes>
            <Route path="/login" element={<Where />} />
            <Route path="*" element={<><ProtectedRoute><p>Signed-in page</p></ProtectedRoute><Where /></>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Couldn't check whether you're signed in.");
    fireEvent.click(screen.getByRole('button', { name: 'in' }));
    await screen.findByText('Signed-in page');
    fireEvent.click(screen.getByRole('button', { name: 'out' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/login'));
  });

  it('another 4xx (a 404 from /auth/me) is signed out too, so nobody is stuck retrying', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(httpError(404, 'User not found'));
    renderAt('/settings');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/login'));
  });

  it('a 401 (renewal refused) is signed out: the login page', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(httpError(401, 'Unauthorized'));
    renderAt('/settings');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/login'));
    expect(screen.queryByText("Couldn't check whether you're signed in.")).toBeNull();
  });
});

describe('registering or setting up after a failed check clears the flag', () => {
  // As with signing in: without the reset, a later logout would show the
  // retry panel instead of the login page.
  it.each([
    ['registering with an invite', '/register?code=made-up-invite'],
    ['the first-run setup', '/setup?token=made-up-setup-token'],
  ])('%s, then logging out, shows the login page', async (_label, entry) => {
    vi.mocked(api.getMe).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.mocked(api.register).mockResolvedValueOnce(pat);
    vi.mocked(api.logout).mockResolvedValueOnce({ success: true });
    // Register checks its invite with a plain fetch.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ valid: true, inviter_name: 'Sam' }), { headers: { 'Content-Type': 'application/json' } }),
    );
    function LogOut() {
      const auth = useAuth();
      return <button onClick={() => { void auth.logout(); }}>out</button>;
    }
    render(
      <MemoryRouter initialEntries={[entry]}>
        <AuthProvider>
          <LogOut />
          <Routes>
            <Route path="/register" element={<Register />} />
            <Route path="/setup" element={<Setup />} />
            <Route path="/login" element={<Where />} />
            <Route path="*" element={<><ProtectedRoute><p>Signed-in page</p></ProtectedRoute><Where /></>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(api.getMe).toHaveBeenCalled());
    const email = await waitFor(() => {
      const el = document.querySelector('input[type="email"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.change(document.querySelector('input[type="text"]')!, { target: { value: 'Pat' } });
    fireEvent.change(email, { target: { value: 'pat@example.test' } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'made-up-pass-1' } });
    fireEvent.click(document.querySelector('button[type="submit"]')!);
    expect(await screen.findByText('Signed-in page')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'out' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/login'));
    expect(screen.queryByText("Couldn't check whether you're signed in.")).toBeNull();
  });
});

describe('signing in brings the user back', () => {
  async function signIn() {
    vi.mocked(api.login).mockResolvedValueOnce(pat);
    fireEvent.change(document.querySelector('input[type="email"]')!, { target: { value: 'pat@example.test' } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'made-up-pass-1' } });
    fireEvent.click(screen.getByRole('button', { name: /sign in/i }));
  }

  it('to ?next= after a full page load to the login page (an expired session)', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(httpError(401));
    renderAt('/login?next=%2Fbuy%2Fmade-up-token%3Ffrom%3Dpush');
    await screen.findByRole('button', { name: /sign in/i });
    await signIn();
    expect(await screen.findByText('Signed-in page')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/buy/made-up-token?from=push');
  });

  it('home, for a ?next= that leaves the site', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(httpError(401));
    renderAt('/login?next=%2F%2Fevil.example%2Fx');
    await screen.findByRole('button', { name: /sign in/i });
    await signIn();
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/'));
  });

  it('to the page ProtectedRoute intercepted (router state), as before', async () => {
    vi.mocked(api.getMe).mockRejectedValueOnce(httpError(401));
    renderAt('/share?url=https%3A%2F%2Fexample.com%2Fx');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/login'));
    await signIn();
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/share?url=https%3A%2F%2Fexample.com%2Fx'));
  });
});
