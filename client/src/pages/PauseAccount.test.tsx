import { describe, it, expect, beforeEach, vi } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as api from '../api';

vi.mock('../api');

// The inactivity reminder's link lands on /pause-account#t=<token>, outside
// the app shell. Opening it pauses nothing. Made-up values only.

const TOKEN = 'B'.repeat(43);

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

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false, hasSetupToken: false });
  vi.mocked(api.getMe).mockRejectedValue(httpError(401, 'Unauthorized'));
  vi.mocked(api.getPublicSavings).mockResolvedValue({ total_saved: 0, purchase_count: 0, since: null, monthly: [] });
});

describe('PauseAccount', () => {
  it('drops the token from the address, checks it, and pauses only when asked', async () => {
    vi.mocked(api.checkPauseLink).mockResolvedValue({ valid: true });
    vi.mocked(api.confirmAccountPause).mockResolvedValue({ ok: true });
    renderAt(`/pause-account#t=${TOKEN}`);

    expect(screen.getByText('Checking your link...')).toBeInTheDocument();
    const button = await screen.findByRole('button', { name: 'Pause my account' });
    expect(screen.getByTestId('location-probe')).toHaveTextContent(/^\/pause-account$/);
    expect(api.checkPauseLink).toHaveBeenCalledWith(TOKEN);
    // Opening the page paused nothing.
    expect(api.confirmAccountPause).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(await screen.findByRole('status')).toHaveTextContent(/Your account is paused/);
    expect(api.confirmAccountPause).toHaveBeenCalledTimes(1);
    expect(api.confirmAccountPause).toHaveBeenCalledWith(TOKEN);
    expect(screen.getByRole('link', { name: 'signing in' })).toHaveAttribute('href', '/login');
  });

  it('says an expired or used link is invalid, without a button', async () => {
    vi.mocked(api.checkPauseLink).mockResolvedValue({ valid: false });
    renderAt(`/pause-account#t=${TOKEN}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid or has expired/);
    expect(screen.queryByRole('button', { name: 'Pause my account' })).not.toBeInTheDocument();
  });

  it('with no token, says the link is invalid and checks nothing', async () => {
    renderAt('/pause-account');
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid or has expired/);
    expect(api.checkPauseLink).not.toHaveBeenCalled();
  });

  it('a link refused on confirm turns invalid; a rate limit says so and keeps the button', async () => {
    vi.mocked(api.checkPauseLink).mockResolvedValue({ valid: true });
    vi.mocked(api.confirmAccountPause).mockRejectedValueOnce(httpError(429));
    renderAt(`/pause-account#t=${TOKEN}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Pause my account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts. Please try again later.');

    vi.mocked(api.confirmAccountPause).mockRejectedValueOnce(httpError(400));
    fireEvent.click(screen.getByRole('button', { name: 'Pause my account' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/invalid or has expired/));
  });

  it('if the check itself fails, still offers the button', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.checkPauseLink).mockRejectedValue(httpError(500));
    renderAt(`/pause-account#t=${TOKEN}`);
    expect(await screen.findByRole('button', { name: 'Pause my account' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check your link just now. You can still try.");
  });
});
