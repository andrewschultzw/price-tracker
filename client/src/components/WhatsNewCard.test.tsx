import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import WhatsNewCard from './WhatsNewCard';
import * as api from '../api';
import type { User } from '../types';

vi.mock('../api');

let mockUser: User | null = null;
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: mockUser }) }));

// Made-up user and notes only: this repo is public.
const user: User = {
  id: 1, email: 'reader@example.test', display_name: 'Reader', role: 'user', is_active: 1,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const NOTES = ['Links in alerts are now clickable.', 'Charts load faster on phones.'];
const TITLE = "What's new in v26.12.15";

function mockRelease(release: api.LatestRelease, settings: Record<string, string> = {}) {
  vi.mocked(api.getLatestRelease).mockResolvedValue(release);
  vi.mocked(api.getSettings).mockResolvedValue(settings);
}

/**
 * Waits until the component has decided (its hidden marker is committed),
 * so "nothing shown" can't pass just because the fetch hadn't come back yet.
 */
async function expectNoCard() {
  expect(await screen.findByTestId('whats-new-decided')).not.toBeVisible();
  expect(screen.queryByText(/What's new/)).not.toBeInTheDocument();
  expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mockUser = user;
  vi.mocked(api.updateSettings).mockResolvedValue({});
});

describe("What's new card", () => {
  it('shows the notes when there are some and this version is unseen', async () => {
    mockRelease({ version: 'v26.12.15', notes: NOTES }, { last_seen_release: 'v26.12.14' });
    render(<WhatsNewCard />);
    expect(await screen.findByRole('heading', { name: TITLE })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map(li => li.textContent)).toEqual(NOTES);
  });

  it('shows for a user who has never dismissed one', async () => {
    mockRelease({ version: 'v26.12.15.2', notes: NOTES });
    render(<WhatsNewCard />);
    expect(await screen.findByRole('heading', { name: "What's new in v26.12.15.2" })).toBeInTheDocument();
  });

  it('loading, then loaded', async () => {
    let resolve!: (r: api.LatestRelease) => void;
    vi.mocked(api.getLatestRelease).mockReturnValue(new Promise(r => { resolve = r; }));
    vi.mocked(api.getSettings).mockResolvedValue({});
    render(<WhatsNewCard />);
    // Nothing while loading: no placeholder pushing the page down.
    expect(screen.queryByText(/What's new/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('whats-new-decided')).not.toBeInTheDocument();
    resolve({ version: 'v26.12.15', notes: NOTES });
    expect(await screen.findByRole('heading', { name: TITLE })).toBeInTheDocument();
  });

  it('hidden once this version has been seen', async () => {
    mockRelease({ version: 'v26.12.15', notes: NOTES }, { last_seen_release: 'v26.12.15' });
    render(<WhatsNewCard />);
    await expectNoCard();
  });

  it('hidden when the release has no notes', async () => {
    mockRelease({ version: 'v26.12.15', notes: [] }, { last_seen_release: 'v26.12.14' });
    render(<WhatsNewCard />);
    await expectNoCard();
  });

  it.each(['dev', 'unknown'])('never shown on a %s build', async version => {
    mockRelease({ version, notes: NOTES });
    render(<WhatsNewCard />);
    await expectNoCard();
  });

  it('signed out: fetches nothing, shows nothing', async () => {
    mockUser = null;
    mockRelease({ version: 'v26.12.15', notes: NOTES });
    render(<WhatsNewCard />);
    await new Promise(r => setTimeout(r, 0));
    expect(api.getLatestRelease).not.toHaveBeenCalled();
    expect(api.getSettings).not.toHaveBeenCalled();
    expect(screen.queryByText(/What's new/)).not.toBeInTheDocument();
  });

  it('dismiss saves this version as seen and hides the card', async () => {
    const u = userEvent.setup();
    mockRelease({ version: 'v26.12.15', notes: NOTES });
    render(<WhatsNewCard />);
    await screen.findByRole('heading', { name: TITLE });
    await u.click(screen.getByRole('button', { name: "Dismiss What's new" }));
    expect(api.updateSettings).toHaveBeenCalledTimes(1);
    expect(api.updateSettings).toHaveBeenCalledWith({ last_seen_release: 'v26.12.15' });
    expect(screen.queryByText(/What's new/)).not.toBeInTheDocument();
  });

  it('stays hidden after a reload once dismissed', async () => {
    const u = userEvent.setup();
    let stored: Record<string, string> = {};
    vi.mocked(api.getLatestRelease).mockResolvedValue({ version: 'v26.12.15', notes: NOTES });
    vi.mocked(api.getSettings).mockImplementation(async () => ({ ...stored }));
    vi.mocked(api.updateSettings).mockImplementation(async data => { stored = { ...stored, ...data }; return stored; });

    const first = render(<WhatsNewCard />);
    await screen.findByRole('heading', { name: TITLE });
    await u.click(screen.getByRole('button', { name: "Dismiss What's new" }));
    first.unmount();

    vi.mocked(api.getSettings).mockClear();
    render(<WhatsNewCard />);
    await expectNoCard();
  });

  it('a failed dismissal is logged; the card still goes away', async () => {
    const u = userEvent.setup();
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockRelease({ version: 'v26.12.15', notes: NOTES });
    vi.mocked(api.updateSettings).mockRejectedValue(new Error('boom'));
    render(<WhatsNewCard />);
    await u.click(await screen.findByRole('button', { name: "Dismiss What's new" }));
    expect(screen.queryByText(/What's new/)).not.toBeInTheDocument();
    await waitFor(() => expect(logError).toHaveBeenCalled());
  });

  it.each([
    ['release', () => {
      vi.mocked(api.getLatestRelease).mockRejectedValue(new Error('Request failed: 500'));
      vi.mocked(api.getSettings).mockResolvedValue({});
    }],
    ['settings', () => {
      vi.mocked(api.getLatestRelease).mockResolvedValue({ version: 'v26.12.15', notes: NOTES });
      vi.mocked(api.getSettings).mockRejectedValue(new Error('Request failed: 500'));
    }],
  ])('a %s fetch error shows nothing and is logged', async (_name, arrange) => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    arrange();
    const { container } = render(<WhatsNewCard />);
    await waitFor(() => expect(logError).toHaveBeenCalledWith("Failed to load What's new", expect.any(Error)));
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText(/500/)).not.toBeInTheDocument();
  });

  it('renders notes as text, never as HTML', async () => {
    mockRelease({ version: 'v26.12.15', notes: ['<b>x</b>', '<img src=x onerror="window.__pwned=1">'] });
    const { container } = render(<WhatsNewCard />);
    await screen.findByRole('heading', { name: TITLE });
    expect(screen.getByText('<b>x</b>')).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });
});
