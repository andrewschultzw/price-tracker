import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { AuthProvider } from '../context/AuthContext';
import Register from './Register';

function renderWithRouter(component: React.ReactNode) {
  return render(
    <BrowserRouter>
      <AuthProvider>
        {component}
      </AuthProvider>
    </BrowserRouter>
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('Register - Invite Validation', () => {
  it('shows loading spinner while validating invite code', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* never resolves */ })));

    // Set up the URL with a code
    window.history.pushState({}, '', '/register?code=testcode123');

    renderWithRouter(<Register />);
    expect(screen.getByText('Checking invite...')).toBeInTheDocument();
  });

  it('shows inviter name when share_display_name is true', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      json: async () => ({
        valid: true,
        inviter_name: 'Alice',
        expires_at: null,
      }),
    });

    window.history.pushState({}, '', '/register?code=testcode123');

    renderWithRouter(<Register />);

    await waitFor(() => {
      expect(screen.getByText('Invited by Alice')).toBeInTheDocument();
    });
  });

  it('shows "Invited" when inviter_name is null', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      json: async () => ({
        valid: true,
        inviter_name: null,
        expires_at: null,
      }),
    });

    window.history.pushState({}, '', '/register?code=testcode123');

    renderWithRouter(<Register />);

    await waitFor(() => {
      expect(screen.getByText('Invited')).toBeInTheDocument();
    });
  });

  it('shows "already used" error for used codes', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      json: async () => ({
        valid: false,
        reason: 'already_used',
      }),
    });

    window.history.pushState({}, '', '/register?code=testcode123');

    renderWithRouter(<Register />);

    await waitFor(() => {
      expect(screen.getByText('This invite has already been redeemed.')).toBeInTheDocument();
    });
  });

  it('shows "not found" error for unknown codes', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      json: async () => ({
        valid: false,
        reason: 'not_found',
      }),
    });

    window.history.pushState({}, '', '/register?code=testcode123');

    renderWithRouter(<Register />);

    await waitFor(() => {
      expect(screen.getByText('This invite link doesn\'t exist.')).toBeInTheDocument();
    });
  });

  it.each([
    ['no reply at all', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a rate limit', async () => ({ status: 429, json: async () => ({ error: 'Too many requests' }) })],
  ])('%s: never calls the invite invalid, and Try again checks it', async (_label, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let down = true;
    globalThis.fetch = vi.fn((url: string) => (
      url.includes('/invite-info/') && !down
        ? Promise.resolve({ json: async () => ({ valid: true, inviter_name: 'Alice', expires_at: null }) })
        : answer()
    )) as never;
    window.history.pushState({}, '', '/register?code=testcode123');

    renderWithRouter(<Register />);

    expect(await screen.findByText("Couldn't load your invite.")).toBeInTheDocument();
    expect(screen.queryByText(/doesn't exist|Invite Invalid/)).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Invited by Alice')).toBeInTheDocument();
  });

  it('shows "expired" error for expired codes', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      json: async () => ({
        valid: false,
        reason: 'expired',
      }),
    });

    window.history.pushState({}, '', '/register?code=testcode123');

    renderWithRouter(<Register />);

    await waitFor(() => {
      expect(screen.getByText('This invite has expired.')).toBeInTheDocument();
    });
  });
});
