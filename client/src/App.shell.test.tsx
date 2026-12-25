import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './context/AuthContext';
import * as api from './api';
import type { User, SavingsSummary } from './types';

vi.mock('./api');

// Regression coverage for the "public pages don't see the session" bug:
// /deals (and others) used to bypass the app shell and hard-code an anonymous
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
  vi.mocked(api.getSavings).mockResolvedValue(someSavings);
  vi.mocked(api.getPublicProduct).mockResolvedValue({
    slug: 'example-widget-abc123',
    display_name: 'Example Widget',
    normalized_url: 'shop.example/widget',
    product_url: null,
    lowest_current_price: 10,
    lowest_ever_price: 8,
    sample_count: 5,
    first_observed: '2026-01-15',
    price_history: [],
  });
  vi.mocked(api.getNotificationHistory).mockResolvedValue([]);
  vi.mocked(api.getUnreadNotificationCount).mockResolvedValue({ count: 0 });
  // The What's new card (signed in only): nothing to announce by default.
  vi.mocked(api.getLatestRelease).mockResolvedValue({ version: 'dev', notes: [] });
  vi.mocked(api.getSettings).mockResolvedValue({});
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

const PUBLIC_PATHS = ['/deals', '/p/example-widget-abc123'];

describe.each(PUBLIC_PATHS)('%s while signed in', path => {
  it('shows the signed-in header (user menu, full nav) and no Sign in link', async () => {
    renderAt(path, true);

    // The hamburger only renders for a signed-in user.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open menu' })).toBeInTheDocument());
    // Let the page's own data load settle so no state update lands after the assertions.
    if (path.startsWith('/p/')) await screen.findByRole('heading', { name: 'Example Widget' });

    const nav = document.querySelector('nav') as HTMLElement;
    expect(within(nav).queryByRole('link', { name: /sign in/i })).not.toBeInTheDocument();
    // The in-page "Want alerts? Sign in" prompt is for anonymous visitors only.
    expect(screen.queryByRole('link', { name: /sign in/i })).not.toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Dashboard' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Projects' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /add item/i })).toBeInTheDocument();
  });
});

describe.each(PUBLIC_PATHS)('%s while anonymous', path => {
  it('shows the Sign in link and only the public nav', async () => {
    renderAt(path, false);

    const nav = document.querySelector('nav') as HTMLElement;
    const signIn = await within(nav).findByRole('link', { name: /sign in/i });
    expect(signIn).toHaveAttribute('href', '/login');
    expect(within(nav).getByRole('link', { name: 'Deals' })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Dashboard' })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: /add item/i })).not.toBeInTheDocument();
  });
});

describe('auth still loading', () => {
  it('does not flash "Sign in" before the session check resolves', async () => {
    vi.mocked(api.getSetupStatus).mockReturnValue(new Promise(() => {}));
    vi.mocked(api.getCommunityDeals).mockResolvedValue({ entries: [], generated_at: '2026-05-06T12:00:00.000Z' });
    vi.mocked(api.getSavings).mockResolvedValue(someSavings);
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
    const link = await screen.findByRole('link', { name: /^Everyone here has saved \$120\.00 since Jan 2026/ });
    expect(link).toHaveAttribute('href', '/savings');
    expect(link).not.toHaveAttribute('target');

    await user.click(link);

    await screen.findByText(/saved by everyone here across 3 purchases/i);
    const nav = document.querySelector('nav') as HTMLElement;
    expect(within(nav).getByRole('link', { name: 'Price Tracker' })).toHaveAttribute('href', '/');
    expect(within(nav).getByRole('link', { name: 'Deals' })).toBeInTheDocument();
  });
});

describe('active nav item', () => {
  it('marks only the current page with aria-current and never the "Add item" button', async () => {
    renderAt('/deals', true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open menu' })).toBeInTheDocument());

    const nav = document.querySelector('nav') as HTMLElement;
    const desktop = within(nav).getByRole('link', { name: 'Dashboard' }).closest('.hidden.md\\:flex') as HTMLElement;
    const deals = within(desktop).getByRole('link', { name: 'Deals' });
    expect(deals).toHaveAttribute('aria-current', 'page');
    expect(within(desktop).getByRole('link', { name: 'Dashboard' })).not.toHaveAttribute('aria-current');
    expect(within(desktop).getByRole('link', { name: 'Projects' })).not.toHaveAttribute('aria-current');

    // The active item is a location marker, not a filled button like "Add item".
    const add = within(desktop).getByRole('link', { name: /add item/i });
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

// Sign-in return path: signing in from a public page returns to it; anything
// that isn't a same-origin relative path falls back to the dashboard.
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname}{location.search}</div>;
}

function renderLoginFlow(entry: string | { pathname: string; state: unknown }) {
  mockApi(false);
  vi.mocked(api.login).mockClear();
  vi.mocked(api.login).mockResolvedValue(authedUser);
  vi.mocked(api.getTrackers).mockResolvedValue([]);
  vi.mocked(api.getTrackerStats).mockResolvedValue({});
  vi.mocked(api.getSettings).mockResolvedValue({});
  vi.mocked(api.getOverlapCounts).mockResolvedValue({});
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <AuthProvider>
        <App />
        <LocationProbe />
      </AuthProvider>
    </MemoryRouter>,
  );
}

async function submitLogin() {
  const user = userEvent.setup();
  // Login's labels aren't associated with their inputs, so select by type.
  await screen.findByRole('heading', { name: 'Sign In' });
  await user.type(document.querySelector('input[type="email"]') as HTMLInputElement, 'dev@example.com');
  await user.type(document.querySelector('input[type="password"]') as HTMLInputElement, 'not-a-real-password');
  await user.click(screen.getByRole('button', { name: /sign in/i }));
}

describe.each(PUBLIC_PATHS)('sign in from %s', path => {
  it('returns to that page after login', async () => {
    const user = userEvent.setup();
    renderLoginFlow(path);
    const nav = document.querySelector('nav') as HTMLElement;
    await user.click(await within(nav).findByRole('link', { name: /sign in/i }));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/login');

    await submitLogin();

    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent(path));
    expect(vi.mocked(api.login)).toHaveBeenCalledTimes(1);
  });
});

describe('the savings page is for signed-in users', () => {
  it('a visitor gets the sign-in page, and the savings after signing in', async () => {
    vi.mocked(api.getSavings).mockClear();
    renderLoginFlow('/savings');
    await screen.findByRole('heading', { name: 'Sign In' });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/login');
    // Nothing asked for the numbers, and nothing shows them.
    expect(api.getSavings).not.toHaveBeenCalled();
    expect(document.body).not.toHaveTextContent(/saved/i);

    await submitLogin();

    await screen.findByText(/saved by everyone here across 3 purchases/i);
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/savings');
  });

  it('a visitor on a public page has no savings line in the footer', async () => {
    vi.mocked(api.getSavings).mockClear();
    renderAt('/deals', false);
    const nav = document.querySelector('nav') as HTMLElement;
    await within(nav).findByRole('link', { name: /sign in/i });
    expect(api.getSavings).not.toHaveBeenCalled();
    expect(document.querySelector('footer')).not.toHaveTextContent(/saved/i);
  });
});

describe('the sign-in page', () => {
  it('says what the app does, and that it is invite only', async () => {
    renderAt('/login', false);
    expect(await screen.findByText('Watches the prices of things you want to buy and tells you when they drop.')).toBeInTheDocument();
    expect(screen.getByText('Invite only.')).toBeInTheDocument();
  });
});

describe('your own wishlist', () => {
  it.each(['/wishlist', '/wishlist/'])('%s opens in the app, marked in the menu', async path => {
    vi.mocked(api.getWishlistShareToken).mockResolvedValue({ token: 'wl_x', share_url: 'https://app.example/wishlist/wl_x' });
    vi.mocked(api.getMyWishlist).mockResolvedValue({ items: [], count: 0, guest_name: '' });
    renderAt(path, true);
    expect(await screen.findByLabelText('Your link')).toHaveValue('https://app.example/wishlist/wl_x');
    expect(within(document.querySelector('nav')!).getByRole('link', { name: 'Wishlist' })).toHaveAttribute('aria-current', 'page');
  });

  it("a guest's link stays outside the app's menus, signed in or not", async () => {
    vi.mocked(api.getPublicWishlist).mockResolvedValue({ display_name: null, items: [] });
    renderAt('/wishlist/wl_x', true);
    expect(await screen.findByRole('heading', { name: 'A Wishlist' })).toBeInTheDocument();
    expect(document.querySelector('nav')).toBeNull();
  });
});

describe('an address without a page', () => {
  // /loginn is drawn without the header, like the page it resembles.
  describe.each(['/no-such-page', '/deals/no-such-page', '/loginn'])('%s', path => {
    it.each([['signed in', true], ['signed out', false]])('says "Page not found", with a way home (%s)', async (_label, signedIn) => {
      renderAt(path, signedIn);
      expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Go to the home page' })).toHaveAttribute('href', '/');
      await waitFor(() => expect(document.title).toBe('Page not found | Price Tracker'));
    });
  });

  it('never shows on a page that exists', async () => {
    renderAt('/deals', true);
    await screen.findByRole('button', { name: 'Open menu' });
    expect(screen.queryByText('Page not found')).toBeNull();
  });
});

describe('sign in from the product page body prompt', () => {
  it('shows the prompt to anonymous visitors and returns to the product after login', async () => {
    const user = userEvent.setup();
    renderLoginFlow('/p/example-widget-abc123');
    await screen.findByRole('heading', { name: 'Example Widget' });
    const main = document.querySelector('main') as HTMLElement;
    await user.click(within(main).getByRole('link', { name: /sign in/i }));

    await submitLogin();

    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent('/p/example-widget-abc123'));
  });
});

describe("What's new card in the shell", () => {
  // Made-up notes only: this repo is public.
  const latest = { version: 'v26.12.15', notes: ['Links in alerts are now clickable.'] };

  // Call counts outlive restoreAllMocks on an automocked module: start clean.
  beforeEach(() => vi.mocked(api.getLatestRelease).mockClear());

  const renderWithNotes = (signedIn: boolean) => {
    mockApi(signedIn);
    vi.mocked(api.getLatestRelease).mockResolvedValue(latest);
    return render(<MemoryRouter initialEntries={['/deals']}><AuthProvider><App /></AuthProvider></MemoryRouter>);
  };

  it('sits inline at the top of the main content for a signed-in user', async () => {
    renderWithNotes(true);
    const heading = await screen.findByRole('heading', { name: "What's new in v26.12.15" });
    const main = document.querySelector('main') as HTMLElement;
    // Inline, not floating: it can't cover the page or the Feedback button.
    expect(main.firstElementChild).toBe(heading.closest('section'));
    expect(heading.closest('section')!.className).not.toMatch(/\b(fixed|absolute|sticky)\b/);
  });

  it('is never fetched or shown for an anonymous visitor', async () => {
    renderWithNotes(false);
    const nav = document.querySelector('nav') as HTMLElement;
    await within(nav).findByRole('link', { name: /sign in/i });
    expect(api.getLatestRelease).not.toHaveBeenCalled();
    expect(screen.queryByText(/What's new/)).not.toBeInTheDocument();
  });

  it('appears after signing in', async () => {
    // renderLoginFlow's mocks are set before render; this one is read only after login.
    renderLoginFlow('/login');
    vi.mocked(api.getLatestRelease).mockResolvedValue(latest);
    expect(api.getLatestRelease).not.toHaveBeenCalled();
    await submitLogin();
    await screen.findByRole('heading', { name: "What's new in v26.12.15" });
    expect(screen.getByText('Links in alerts are now clickable.')).toBeInTheDocument();
  });
});

describe('Feedback button and footer', () => {
  it('comes after the footer for a signed-in user, so its reserved room is below the footer', async () => {
    renderAt('/deals', true);
    const button = await screen.findByRole('button', { name: 'Feedback' });
    const footer = document.querySelector('footer') as HTMLElement;
    expect(footer.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(footer.compareDocumentPosition(screen.getByTestId('feedback-button-spacer')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('login return path validation', () => {
  it('keeps the query string of an allowed path', async () => {
    renderLoginFlow({ pathname: '/login', state: { from: '/deals?x=1' } });
    await submitLogin();
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent('/deals?x=1'));
  });

  it.each([
    ['protocol-relative URL', '//evil.example/deals'],
    ['absolute URL', 'https://evil.example/'],
    ['backslash trick', '/\\evil.example'],
    ['non-string', { path: '/deals' }],
  ])('falls back to / for a %s', async (_name, from) => {
    renderLoginFlow({ pathname: '/login', state: { from } });
    await submitLogin();
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent(/^\/$/));
  });

  it('goes to / when there is no return path', async () => {
    renderLoginFlow('/login');
    await submitLogin();
    await waitFor(() => expect(screen.getByTestId('location-probe')).toHaveTextContent(/^\/$/));
  });
});
