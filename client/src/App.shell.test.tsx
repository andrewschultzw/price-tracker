import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './context/AuthContext';
import * as api from './api';
import type { User, SavingsSummary } from './types';

vi.mock('./api');

// Regression coverage for the "public pages don't see the session" bug:
// /deals and /savings used to bypass the app shell and hard-code an anonymous
// header, so a signed-in user saw "Sign in" there. Every page must now render
// the same header, driven by AuthContext.

const authedUser: User = {
  id: 1,
  email: 'andrew@example.com',
  display_name: 'Andrew',
  role: 'user',
  is_active: 1,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const someSavings: SavingsSummary = {
  total_saved: 120,
  purchase_count: 3,
  since: '2026-01-15T00:00:00Z',
  monthly: [{ month: '2026-01', saved: 120 }],
};

function mockApi(signedIn: boolean) {
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false, hasSetupToken: false });
  if (signedIn) vi.mocked(api.getMe).mockResolvedValue(authedUser);
  else vi.mocked(api.getMe).mockRejectedValue(new Error('Not authenticated'));
  vi.mocked(api.getCommunityDeals).mockResolvedValue({ entries: [], generated_at: '2026-05-06T12:00:00.000Z' });
  vi.mocked(api.getPublicSavings).mockResolvedValue(someSavings);
  vi.mocked(api.getNotificationHistory).mockResolvedValue([]);
  vi.mocked(api.getUnreadNotificationCount).mockResolvedValue({ count: 0 });
}

function renderAt(path: string, signedIn: boolean) {
  mockApi(signedIn);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <App />
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe.each(['/deals', '/savings'])('%s while signed in', path => {
  it('shows the signed-in header (user menu, full nav) and no Sign in link', async () => {
    renderAt(path, true);

    // The hamburger only renders for a signed-in user.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open menu' })).toBeInTheDocument());

    const nav = document.querySelector('nav') as HTMLElement;
    expect(within(nav).queryByRole('link', { name: /sign in/i })).not.toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Dashboard' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Projects' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /add tracker/i })).toBeInTheDocument();
  });
});

describe.each(['/deals', '/savings'])('%s while anonymous', path => {
  it('shows the Sign in link and only the public nav', async () => {
    renderAt(path, false);

    const nav = document.querySelector('nav') as HTMLElement;
    const signIn = await within(nav).findByRole('link', { name: /sign in/i });
    expect(signIn).toHaveAttribute('href', '/login');
    expect(within(nav).getByRole('link', { name: 'Deals' })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Dashboard' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: /add tracker/i })).not.toBeInTheDocument();
  });
});

describe('auth still loading', () => {
  it('does not flash "Sign in" before the session check resolves', async () => {
    vi.mocked(api.getSetupStatus).mockReturnValue(new Promise(() => {}));
    vi.mocked(api.getCommunityDeals).mockResolvedValue({ entries: [], generated_at: '2026-05-06T12:00:00.000Z' });
    vi.mocked(api.getPublicSavings).mockResolvedValue(someSavings);
    render(
      <MemoryRouter initialEntries={['/deals']}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>,
    );
    const nav = document.querySelector('nav') as HTMLElement;
    expect(within(nav).getByRole('link', { name: 'Price Tracker' })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: /sign in/i })).not.toBeInTheDocument();
  });
});

describe('footer savings link', () => {
  it('lands on /savings inside the standard layout with a way back', async () => {
    const user = userEvent.setup();
    renderAt('/deals', true);
    const link = await screen.findByRole('link', { name: /saved \$120\.00/i });
    expect(link).toHaveAttribute('href', '/savings');
    expect(link).not.toHaveAttribute('target');

    await user.click(link);

    await screen.findByText(/saved across 3 purchases/i);
    const nav = document.querySelector('nav') as HTMLElement;
    expect(within(nav).getByRole('link', { name: 'Price Tracker' })).toHaveAttribute('href', '/');
    expect(within(nav).getByRole('link', { name: 'Deals' })).toBeInTheDocument();
  });
});

describe('active nav item', () => {
  it('marks only the current page with aria-current and never the Add Tracker button', async () => {
    renderAt('/deals', true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open menu' })).toBeInTheDocument());

    const nav = document.querySelector('nav') as HTMLElement;
    const desktop = within(nav).getByRole('link', { name: 'Dashboard' }).closest('.hidden.md\\:flex') as HTMLElement;
    const deals = within(desktop).getByRole('link', { name: 'Deals' });
    expect(deals).toHaveAttribute('aria-current', 'page');
    expect(within(desktop).getByRole('link', { name: 'Dashboard' })).not.toHaveAttribute('aria-current');
    expect(within(desktop).getByRole('link', { name: 'Projects' })).not.toHaveAttribute('aria-current');

    // The active item is a location marker, not a filled button like Add Tracker.
    const add = within(desktop).getByRole('link', { name: /add tracker/i });
    expect(add).toHaveClass('bg-primary');
    expect(deals).not.toHaveClass('bg-primary');
    expect(deals).toHaveClass('border-primary');
  });

  it('marks the active item in the mobile drawer too', async () => {
    const user = userEvent.setup();
    renderAt('/deals', true);
    await user.click(await screen.findByRole('button', { name: 'Open menu' }));

    const drawer = screen.getByRole('button', { name: 'Close menu' }).closest('nav')!.querySelector('.md\\:hidden.border-t') as HTMLElement;
    expect(within(drawer).getByRole('link', { name: 'Deals' })).toHaveAttribute('aria-current', 'page');
    expect(within(drawer).getByRole('link', { name: 'Dashboard' })).not.toHaveAttribute('aria-current');
    expect(within(drawer).getByRole('link', { name: 'Deals' })).not.toHaveClass('bg-primary');
  });
});
