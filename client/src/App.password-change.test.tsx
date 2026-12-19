import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import App from './App';
import { AuthProvider, useAuth } from './context/AuthContext';
import * as api from './api';
import type { Tracker, User } from './types';

vi.mock('./api');

// After an admin reset the user must choose a new password: every protected
// page sends them to the bare /change-password page, which they can only
// complete or sign out of. Made-up values only.

const flagged: User = {
  id: 2, email: 'pat@example.test', display_name: 'Pat', role: 'user', is_active: 1,
  must_change_password: true,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};

const tracker: Tracker = {
  id: 1, name: 'Widget', url: 'https://example.com/widget', normalized_url: null,
  threshold_price: null, check_interval_minutes: 60, css_selector: null, last_price: 50,
  last_checked_at: '2026-05-20T00:00:00Z', last_error: null, consecutive_failures: 0,
  status: 'active', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  errored_seller_count: 0,
};

/** Every path the router took, in order. */
let visited: string[];
function LocationProbe() {
  const location = useLocation();
  const { user } = useAuth();
  if (visited[visited.length - 1] !== location.pathname) visited.push(location.pathname);
  return (
    <>
      <div data-testid="location-probe">{location.pathname}</div>
      <div data-testid="user-probe">{user?.email ?? 'nobody'}</div>
    </>
  );
}

function mockServer(user: User) {
  let me = user;
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false, hasSetupToken: false });
  vi.mocked(api.getMe).mockImplementation(async () => me);
  vi.mocked(api.changePassword).mockImplementation(async () => {
    me = { ...me, must_change_password: false };
    return { success: true, revoked_api_tokens: 0 };
  });
  vi.mocked(api.logout).mockResolvedValue({ success: true });
  vi.mocked(api.getTrackers).mockResolvedValue([tracker]);
  vi.mocked(api.getTrackerStats).mockResolvedValue({});
  vi.mocked(api.getSettings).mockResolvedValue({});
  vi.mocked(api.getOverlapCounts).mockResolvedValue({});
  vi.mocked(api.getPublicSavings).mockResolvedValue({ total_saved: 0, purchase_count: 0, since: null, monthly: [] });
  vi.mocked(api.getNotificationHistory).mockResolvedValue([]);
  vi.mocked(api.getUnreadNotificationCount).mockResolvedValue({ count: 0 });
  vi.mocked(api.getLatestRelease).mockResolvedValue({ version: 'dev', notes: [] });
}

function renderAt(path: string) {
  return render(
    <StrictMode>
      <MemoryRouter initialEntries={[path]}>
        <AuthProvider>
          <App />
          <LocationProbe />
        </AuthProvider>
      </MemoryRouter>
    </StrictMode>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  visited = [];
});

describe('a user who must change their password', () => {
  it('is sent from a protected page to /change-password once, and the shell does not load', async () => {
    mockServer(flagged);
    renderAt('/');
    await screen.findByRole('heading', { name: /choose a new password/i });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/change-password');
    expect(visited).toEqual(['/', '/change-password']);
    // Bare page: none of the shell's calls (which the server would refuse).
    expect(api.getTrackers).not.toHaveBeenCalled();
    expect(api.getNotificationHistory).not.toHaveBeenCalled();
    expect(api.getUnreadNotificationCount).not.toHaveBeenCalled();
    expect(api.getLatestRelease).not.toHaveBeenCalled();
  });

  it('is sent there from a public page too (/deals), before any of the shell calls the server', async () => {
    mockServer(flagged);
    renderAt('/deals');
    await screen.findByRole('heading', { name: /choose a new password/i });
    expect(visited).toEqual(['/deals', '/change-password']);
    expect(api.getUnreadNotificationCount).not.toHaveBeenCalled();
    expect(api.getLatestRelease).not.toHaveBeenCalled();
  });

  it('shows Loading first, then the form (loading and loaded states)', async () => {
    mockServer(flagged);
    renderAt('/change-password');
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
    await screen.findByLabelText(/temporary password/i);
    expect(screen.queryByText(/also sign out the browser extension/i)).not.toBeInTheDocument();
  });

  it('after changing it, lands on the dashboard', async () => {
    mockServer(flagged);
    renderAt('/change-password');
    fireEvent.change(await screen.findByLabelText(/temporary password/i), { target: { value: 'Temp-pass-1234' } });
    fireEvent.change(screen.getByLabelText(/^new password$/i), { target: { value: 'my-own-pass-9' } });
    fireEvent.change(screen.getByLabelText(/new password again/i), { target: { value: 'my-own-pass-9' } });
    fireEvent.click(screen.getByRole('button', { name: /change password/i }));

    await screen.findByRole('heading', { name: /dashboard/i });
    expect(api.changePassword).toHaveBeenCalledWith('Temp-pass-1234', 'my-own-pass-9', false);
    expect(screen.getByTestId('location-probe')).toHaveTextContent(/^\/$/);
  });

  it('can sign out instead', async () => {
    mockServer(flagged);
    renderAt('/change-password');
    fireEvent.click(await screen.findByRole('button', { name: /sign out/i }));
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent('/login'));
    expect(api.logout).toHaveBeenCalled();
  });

  // The session may still be live after a failed logout (a time limit
  // included), and the login page would let the next person in as this
  // user: stay here and say so.
  it('a sign out that fails stays on this page, still signed in, and says so', async () => {
    mockServer(flagged);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());
    vi.mocked(api.logout).mockRejectedValueOnce(Object.assign(new Error('made-up abort'), { name: 'AbortError' }));
    renderAt('/change-password');
    fireEvent.click(await screen.findByRole('button', { name: /sign out/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't log out. Please try again.");
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/change-password');
    expect(visited).not.toContain('/login');
    expect(screen.getByRole('heading', { name: /choose a new password/i })).toBeInTheDocument();
    expect(error).toHaveBeenCalledWith('Logout failed', expect.any(Error));

    // Trying again, and it works this time.
    fireEvent.click(screen.getByRole('button', { name: /sign out/i }));
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent('/login'));
  });

  it('a password change that finishes after signing out does not bring the user back', async () => {
    mockServer(flagged);
    let finishChange!: () => void;
    vi.mocked(api.changePassword).mockImplementationOnce(
      () => new Promise(resolve => { finishChange = () => resolve({ success: true, revoked_api_tokens: 0 }); }),
    );
    renderAt('/change-password');
    fireEvent.change(await screen.findByLabelText(/temporary password/i), { target: { value: 'Temp-pass-1234' } });
    fireEvent.change(screen.getByLabelText(/^new password$/i), { target: { value: 'my-own-pass-9' } });
    fireEvent.change(screen.getByLabelText(/new password again/i), { target: { value: 'my-own-pass-9' } });
    fireEvent.click(screen.getByRole('button', { name: /change password/i }));
    await waitFor(() => expect(api.changePassword).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: /sign out/i }));
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent('/login'));

    expect(screen.getByTestId('user-probe')).toHaveTextContent('nobody');
    await act(async () => { finishChange(); await new Promise(r => setTimeout(r, 0)); });
    // Still signed out, on the login page: nothing came back.
    expect(screen.getByTestId('user-probe')).toHaveTextContent('nobody');
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/login');
    expect(screen.getByRole('button', { name: /sign in/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sign out|logout/i })).toBeNull();
  });
});

describe('a user who does not need to', () => {
  it('opening /change-password goes to Settings', async () => {
    mockServer({ ...flagged, must_change_password: false });
    renderAt('/change-password');
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent('/settings'));
  });

  it('reaches protected pages as before', async () => {
    mockServer({ ...flagged, must_change_password: false });
    renderAt('/');
    await screen.findByRole('heading', { name: /dashboard/i });
  });
});
