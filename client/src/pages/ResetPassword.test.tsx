import { describe, it, expect, beforeEach, vi } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as api from '../api';

vi.mock('../api');

// The emailed link lands on /reset-password#t=<token>, signed out, outside the
// app shell. Made-up values only.

const TOKEN = 'A'.repeat(43);

function httpError(status: number, message = 'nope'): api.HttpError {
  return Object.assign(new Error(message), { status });
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname + location.hash}</div>;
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

function fill(password: string, confirm = password) {
  fireEvent.change(screen.getByLabelText(/^new password$/i), { target: { value: password } });
  fireEvent.change(screen.getByLabelText(/new password again/i), { target: { value: confirm } });
  fireEvent.click(screen.getByRole('button', { name: /set new password/i }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false, hasSetupToken: false });
  vi.mocked(api.getMe).mockRejectedValue(httpError(401, 'Unauthorized'));
  // The footer on bare pages.
  vi.mocked(api.getPublicSavings).mockResolvedValue({ total_saved: 0, purchase_count: 0, since: null, monthly: [] });
});

describe('ResetPassword', () => {
  it('drops the token from the address, checks it, and sets the new password', async () => {
    vi.mocked(api.checkResetLink).mockResolvedValue({ valid: true });
    vi.mocked(api.completePasswordReset).mockResolvedValue({ ok: true });
    renderAt(`/reset-password#t=${TOKEN}`);

    await screen.findByLabelText(/^new password$/i);
    // The fragment is gone from the URL, but StrictMode's second effect run
    // still had the token: every check used it.
    expect(screen.getByTestId('location-probe')).toHaveTextContent(/^\/reset-password$/);
    expect(api.checkResetLink).toHaveBeenCalled();
    for (const call of vi.mocked(api.checkResetLink).mock.calls) expect(call).toEqual([TOKEN]);

    fill('new-pass-456');
    expect(await screen.findByRole('status')).toHaveTextContent(/password changed/i);
    expect(api.completePasswordReset).toHaveBeenCalledWith(TOKEN, 'new-pass-456');
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/login');
  });

  it('says the link is invalid without asking the server when there is no usable token', async () => {
    renderAt('/reset-password#t=too-short');
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid or has expired/i);
    expect(screen.getByRole('link', { name: /ask for a new one/i })).toHaveAttribute('href', '/forgot-password');
    expect(api.checkResetLink).not.toHaveBeenCalled();
  });

  it('says the link is invalid when the server does', async () => {
    vi.mocked(api.checkResetLink).mockResolvedValue({ valid: false });
    renderAt(`/reset-password#t=${TOKEN}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid or has expired/i);
    expect(screen.queryByLabelText(/^new password$/i)).not.toBeInTheDocument();
  });

  it('catches a mismatch and a short password before sending anything', async () => {
    vi.mocked(api.checkResetLink).mockResolvedValue({ valid: true });
    renderAt(`/reset-password#t=${TOKEN}`);
    await screen.findByLabelText(/^new password$/i);

    fill('new-pass-456', 'new-pass-789');
    expect(await screen.findByRole('alert')).toHaveTextContent(/do not match/i);
    fill('short');
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least 8/i);
    expect(api.completePasswordReset).not.toHaveBeenCalled();
  });

  it('shows the invalid-link message when the server refuses the reset', async () => {
    vi.mocked(api.checkResetLink).mockResolvedValue({ valid: true });
    vi.mocked(api.completePasswordReset).mockRejectedValue(httpError(400, 'This link is invalid or has expired'));
    renderAt(`/reset-password#t=${TOKEN}`);
    await screen.findByLabelText(/^new password$/i);
    fill('new-pass-456');
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid or has expired/i);
    expect(screen.queryByLabelText(/^new password$/i)).not.toBeInTheDocument();
  });

  it('keeps the form on 429 so the owner can try again later', async () => {
    vi.mocked(api.checkResetLink).mockResolvedValue({ valid: true });
    vi.mocked(api.completePasswordReset).mockRejectedValue(httpError(429));
    renderAt(`/reset-password#t=${TOKEN}`);
    await screen.findByLabelText(/^new password$/i);
    fill('new-pass-456');
    expect(await screen.findByRole('alert')).toHaveTextContent(/too many attempts/i);
    expect(screen.getByLabelText(/^new password$/i)).toBeInTheDocument();
  });
});

describe('ResetPassword when the server or network fails', () => {
  it('a failed check (offline or 5xx) keeps the form and says so, rather than calling the link invalid', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.checkResetLink).mockRejectedValue(new TypeError('Failed to fetch'));
    vi.mocked(api.completePasswordReset).mockResolvedValue({ ok: true });
    renderAt(`/reset-password#t=${TOKEN}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't check your link/i);
    fill('new-pass-456');
    expect(await screen.findByRole('status')).toHaveTextContent(/password changed/i);
    expect(api.completePasswordReset).toHaveBeenCalledWith(TOKEN, 'new-pass-456');
    logged.mockRestore();
  });

  it('a 5xx on submit keeps the form with a generic message', async () => {
    vi.mocked(api.checkResetLink).mockResolvedValue({ valid: true });
    vi.mocked(api.completePasswordReset).mockRejectedValue(httpError(500, 'Internal Server Error'));
    renderAt(`/reset-password#t=${TOKEN}`);
    await screen.findByLabelText(/^new password$/i);
    fill('new-pass-456');
    expect(await screen.findByRole('alert')).toHaveTextContent(/something went wrong/i);
    expect(screen.getByLabelText(/^new password$/i)).toBeInTheDocument();
  });
});

describe('the sign-in page', () => {
  it('links to the forgot-password page, which opens outside the app shell', async () => {
    renderAt('/login');
    fireEvent.click(await screen.findByRole('link', { name: /forgot password/i }));
    expect(await screen.findByRole('heading', { name: /forgot your password/i })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent('/forgot-password'));
    expect(api.getTrackers).not.toHaveBeenCalled();
  });
});
