import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Admin from './Admin';
import * as api from '../api';
import type { User } from '../types';

vi.mock('../api');

// Made-up users only: this repo is public.
function user(over: Partial<User>): User {
  return {
    id: 1, email: 'someone@example.test', display_name: 'Someone', role: 'user', is_active: 1,
    created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00', tracker_count: 0,
    last_seen_at: null, paused_at: null, ...over,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getInvites).mockResolvedValue([]);
  vi.mocked(api.getPausedStores).mockResolvedValue({ paused_hosts: [] });
  vi.mocked(api.listAgentKeys).mockResolvedValue([]);
  vi.mocked(api.listAdminFeedback).mockResolvedValue({ counts: { submitted: 0, approved: 0, in_progress: 0, not_planned: 0, fixed: 0 }, total: 0, items: [] });
  vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 0 });
});

const rowOf = (name: string) => screen.getByText(name).closest('tr')!;

describe('Admin users tab: last seen and paused', () => {
  it('shows Loading, then each user with their status and last seen day', async () => {
    const users = deferred<User[]>();
    vi.mocked(api.getUsers).mockReturnValue(users.promise);
    render(<MemoryRouter initialEntries={['/admin']}><Admin /></MemoryRouter>);
    expect(screen.getByText('Loading...')).toBeInTheDocument();

    users.resolve([
      user({ id: 1, display_name: 'Ana Active', last_seen_at: '2026-12-20 15:00:00' }),
      user({ id: 2, display_name: 'Pia Paused', last_seen_at: '2026-08-01 09:00:00', paused_at: '2026-11-01 03:00:00', paused_reason: 'inactive' }),
      user({ id: 5, display_name: 'Lou Link', last_seen_at: '2026-09-01 09:00:00', paused_at: '2026-10-02 10:00:00', paused_reason: 'link' }),
      user({ id: 3, display_name: 'Ida Inactive', is_active: 0, paused_at: '2026-11-01 03:00:00' }),
      user({ id: 4, display_name: 'Nell New' }),
    ]);
    await screen.findByText('Ana Active');
    expect(screen.getByRole('columnheader', { name: 'Last seen' })).toBeInTheDocument();

    const day = (sql: string) => new Date(sql.replace(' ', 'T') + 'Z').toLocaleDateString();
    expect(within(rowOf('Ana Active')).getByText('Active')).toBeInTheDocument();
    expect(within(rowOf('Ana Active')).getByText(day('2026-12-20 15:00:00'))).toBeInTheDocument();

    const paused = within(rowOf('Pia Paused')).getByText('Paused');
    expect(paused).toHaveAttribute('title', "Paused after 90 days unused: their trackers aren't checked until they next sign in");
    expect(within(rowOf('Lou Link')).getByText('Paused'))
      .toHaveAttribute('title', "They paused it from the reminder email: their trackers aren't checked until they next sign in");
    expect(within(rowOf('Pia Paused')).getByText(day('2026-08-01 09:00:00'))).toBeInTheDocument();

    // Deactivated wins over paused.
    expect(within(rowOf('Ida Inactive')).getByText('Inactive')).toBeInTheDocument();
    expect(within(rowOf('Ida Inactive')).queryByText('Paused')).not.toBeInTheDocument();
    expect(within(rowOf('Ida Inactive')).getByText('Inactive')).not.toHaveAttribute('title');

    expect(within(rowOf('Nell New')).getByText('Never')).toBeInTheDocument();
  });
});
