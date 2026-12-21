import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AuditLog, { AUDIT_PAGE_SIZE } from './AuditLog';
import Admin from '../pages/Admin';
import * as api from '../api';
import type { User } from '../types';

// Keep the real AUDIT_EVENTS list; mock only the calls.
vi.mock('../api', async orig => {
  const real = (await orig()) as typeof api;
  return {
    ...real,
    listAudit: vi.fn(),
    getUsers: vi.fn(),
    getInvites: vi.fn(),
    getPausedStores: vi.fn(),
    listAdminFeedback: vi.fn(),
    countResetRequests: vi.fn(),
  };
});

// Made-up users and documentation IPs only: this repo is public.
const users = [
  { id: 1, email: 'admin@example.test', display_name: 'Ada Admin', role: 'admin', is_active: 1 },
  { id: 2, email: 'pat@example.test', display_name: 'Pat Example', role: 'user', is_active: 1 },
] as unknown as User[];

function entry(over: Partial<api.AuditEntry> = {}): api.AuditEntry {
  return {
    id: 1, created_at: '2026-12-01 10:00:00', actor_user_id: 1, event: 'auth.login',
    target_type: 'user', target_id: 1, ip: '203.0.113.9', detail: null, ...over,
  };
}

const list = vi.mocked(api.listAudit);

beforeEach(() => {
  vi.clearAllMocks();
  list.mockResolvedValue({ total: 0, items: [] });
});

describe('AuditLog', () => {
  it('shows Loading, then the rows with names in place of user ids', async () => {
    let resolve!: (v: { total: number; items: api.AuditEntry[] }) => void;
    list.mockReturnValue(new Promise(r => { resolve = r; }));
    render(<AuditLog users={users} />);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    resolve({
      total: 2,
      items: [
        entry({ id: 5, event: 'user.role_changed', target_id: 2, detail: 'user -> admin' }),
        entry({ id: 4, event: 'auth.login_failed', actor_user_id: null, target_type: null, target_id: null, detail: 'no such account' }),
      ],
    });
    const row = await screen.findByTestId('audit-5');
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument();
    expect(within(row).getByText('user.role_changed')).toBeInTheDocument();
    expect(within(row).getByText('Ada Admin')).toBeInTheDocument();
    expect(within(row).getByText('Pat Example')).toBeInTheDocument();
    expect(within(row).getByText('203.0.113.9')).toBeInTheDocument();
    expect(within(row).getByText('user -> admin')).toBeInTheDocument();
    expect(within(screen.getByTestId('audit-4')).getByText('no such account')).toBeInTheDocument();
    expect(screen.getByText('1–2 of 2')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith({ event: undefined, userId: undefined, limit: AUDIT_PAGE_SIZE, offset: 0 });
  });

  it('says so when there are no entries, and when loading fails', async () => {
    const { unmount } = render(<AuditLog users={users} />);
    await screen.findByText('No entries.');
    unmount();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    list.mockRejectedValue(new Error('boom'));
    render(<AuditLog users={users} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the audit log.');
    expect(err).toHaveBeenCalled();
  });

  it('filters by event and by user, back to the first page', async () => {
    list.mockResolvedValue({ total: 120, items: [entry()] });
    render(<AuditLog users={users} />);
    await screen.findByTestId('audit-1');
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 })));

    const eventSelect = screen.getByLabelText('Event');
    expect(within(eventSelect).getAllByRole('option')).toHaveLength(api.AUDIT_EVENTS.length + 1);
    fireEvent.change(eventSelect, { target: { value: 'password.admin_reset' } });
    await waitFor(() => expect(list).toHaveBeenLastCalledWith({ event: 'password.admin_reset', userId: undefined, limit: 50, offset: 0 }));
    fireEvent.change(screen.getByLabelText('User'), { target: { value: '2' } });
    await waitFor(() => expect(list).toHaveBeenLastCalledWith({ event: 'password.admin_reset', userId: 2, limit: 50, offset: 0 }));
  });

  it('pages: Newer is off on the first page, Older is off on the last (later pages bring no total)', async () => {
    list.mockImplementation(async opts => ({ total: opts?.offset ? null : 60, items: [entry()] }));
    render(<AuditLog users={users} />);
    await screen.findByText('1–50 of 60');
    expect(screen.getByRole('button', { name: 'Newer' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('51–60 of 60');
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    await screen.findByText('1–50 of 60');
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }));
  });

  it("a new filter drops the old one's total: no Older, and no old count, until its own first page arrives (or after it failed)", async () => {
    list.mockResolvedValueOnce({ total: 500, items: [entry()] });
    render(<AuditLog users={users} />);
    await screen.findByText('1–50 of 500');

    // The new filter's first page is slow, then fails.
    let fail!: (e: Error) => void;
    list.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'password.admin_reset' } });
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(screen.queryByText(/of 500/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Older' })).not.toBeInTheDocument();

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fail(new Error('boom'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the audit log.');
    expect(err).toHaveBeenCalled();
    expect(screen.queryByText(/of 500/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Older' })).not.toBeInTheDocument();

    // The next filter's first page brings its own total.
    list.mockResolvedValueOnce({ total: 3, items: [entry({ id: 9 })] });
    fireEvent.change(screen.getByLabelText('User'), { target: { value: '2' } });
    await screen.findByText('1–3 of 3');
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
    // The failed filter's message went with it.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("a failed page's message goes when another page is asked for", async () => {
    list.mockResolvedValueOnce({ total: 120, items: [entry()] });
    render(<AuditLog users={users} />);
    await screen.findByText('1–50 of 120');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    list.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the audit log.');
    expect(err).toHaveBeenCalled();

    let answer!: (r: { total: number | null; items: ReturnType<typeof entry>[] }) => void;
    list.mockReturnValueOnce(new Promise(r => { answer = r; }));
    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    // Cleared as soon as it is asked for, not once it arrives.
    expect(screen.queryByRole('alert')).toBeNull();
    answer({ total: null, items: [entry()] });
    await screen.findByText('1–50 of 120');
  });

  it('has no control that changes or deletes an entry', async () => {
    list.mockResolvedValue({ total: 1, items: [entry()] });
    render(<AuditLog users={users} />);
    await screen.findByTestId('audit-1');
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Newer', 'Older']);
  });
});

describe('Admin: the Audit log tab', () => {
  it('opens from ?tab=audit, after the page loads, with the users for names', async () => {
    vi.mocked(api.getUsers).mockResolvedValue(users);
    vi.mocked(api.getInvites).mockResolvedValue([]);
    vi.mocked(api.getPausedStores).mockResolvedValue({ paused_hosts: [] });
    vi.mocked(api.listAdminFeedback).mockResolvedValue({
      counts: { submitted: 0, in_progress: 0, fixed: 0, wont_fix: 0 }, total: 0, items: [],
    } as unknown as Awaited<ReturnType<typeof api.listAdminFeedback>>);
    vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 0 });
    list.mockResolvedValue({ total: 1, items: [entry({ actor_user_id: 2, target_id: 2 })] });
    render(<MemoryRouter initialEntries={['/admin?tab=audit']}><Admin /></MemoryRouter>);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    const row = await screen.findByTestId('audit-1');
    expect(within(row).getAllByText('Pat Example')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /Audit log/ })).toHaveClass('bg-primary');
  });
});
