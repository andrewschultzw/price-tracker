import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Admin from '../pages/Admin';
import * as api from '../api';

vi.mock('../api');

// Admin: the password-resets tab. Made-up accounts only: this repo is public.

function req(over: Partial<api.ResetRequest> = {}): api.ResetRequest {
  return {
    id: 4, user_id: 2, email: 'pat@example.test', display_name: 'Pat Example', email_verified_at: null,
    status: 'pending', request_count: 1,
    requested_at: '2026-12-15 10:00:00', last_requested_at: '2026-12-15 10:00:00',
    decided_at: null, decided_by_name: null, token_expires_at: null, email_sent_at: null, ...over,
  };
}

function renderAdmin(url = '/admin?tab=resets') {
  return render(<MemoryRouter initialEntries={[url]}><Admin /></MemoryRouter>);
}

const row = (id: number) => screen.findByTestId(`reset-request-${id}`);
let confirmSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getUsers).mockResolvedValue([]);
  vi.mocked(api.getInvites).mockResolvedValue([]);
  vi.mocked(api.getPausedStores).mockResolvedValue({ paused_hosts: [] });
  vi.mocked(api.listAdminFeedback).mockResolvedValue({
    counts: { submitted: 0, approved: 0, in_progress: 0, not_planned: 0, fixed: 0 }, total: 0, items: [],
  });
  vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 0 });
  vi.mocked(api.listResetRequests).mockResolvedValue([]);
  confirmSpy = vi.fn(() => true);
  vi.stubGlobal('confirm', confirmSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Admin password resets tab', () => {
  it('shows the pending count as a badge on every tab', async () => {
    vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 2 });
    renderAdmin('/admin');
    expect(await screen.findByLabelText('2 reset requests awaiting review')).toHaveTextContent('2');
    expect(api.listResetRequests).not.toHaveBeenCalled();
  });

  it('lists open requests with the account, the count and the link state, and highlights a deep-linked one', async () => {
    vi.mocked(api.listResetRequests).mockResolvedValue([
      req({ id: 4, request_count: 3, last_requested_at: '2026-12-15 12:00:00', email_verified_at: '2026-11-01 09:00:00' }),
      req({ id: 5, user_id: 3, email: 'sam@example.test', display_name: 'Sam Example', status: 'approved',
        email_sent_at: '2026-12-15 11:00:00', token_expires_at: '2000-01-01 00:00:00' }),
    ]);
    renderAdmin('/admin?tab=resets&id=5');

    const pat = await row(4);
    expect(pat).toHaveTextContent('pat@example.test');
    expect(pat).toHaveTextContent('verified');
    expect(pat).toHaveTextContent('3 times');
    expect(pat).toHaveTextContent('Waiting for review');
    expect(within(pat).getByRole('button', { name: /approve/i })).toBeInTheDocument();

    const sam = await row(5);
    expect(sam).not.toHaveTextContent('verified');
    expect(sam).toHaveTextContent('the link has expired');
    expect(within(sam).getByRole('button', { name: /send a new link/i })).toBeInTheDocument();
    expect(sam.className).toContain('border-primary');
    expect(pat.className).not.toContain('border-primary');

    // The list's pending count updates the badge.
    expect(await screen.findByLabelText('1 reset requests awaiting review')).toBeInTheDocument();
  });

  it('approves only after a confirm that names the address, then reloads', async () => {
    vi.mocked(api.listResetRequests).mockResolvedValueOnce([req()]).mockResolvedValue([]);
    vi.mocked(api.approveResetRequest).mockResolvedValue({ status: 'approved', expires_at: '2026-12-15 11:00:00' });
    renderAdmin();
    fireEvent.click(within(await row(4)).getByRole('button', { name: /approve/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Emailed a reset link to pat@example.test.');
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('pat@example.test'));
    expect(api.approveResetRequest).toHaveBeenCalledWith(4);
    expect(await screen.findByText('No open requests.')).toBeInTheDocument();
  });

  it('does nothing when the confirm is cancelled', async () => {
    confirmSpy.mockReturnValue(false);
    vi.mocked(api.listResetRequests).mockResolvedValue([req()]);
    renderAdmin();
    const pat = await row(4);
    fireEvent.click(within(pat).getByRole('button', { name: /approve/i }));
    fireEvent.click(within(pat).getByRole('button', { name: /deny/i }));
    expect(api.approveResetRequest).not.toHaveBeenCalled();
    expect(api.denyResetRequest).not.toHaveBeenCalled();
  });

  it('denies and sends a new link', async () => {
    vi.mocked(api.listResetRequests).mockResolvedValue([
      req(), req({ id: 5, email: 'sam@example.test', status: 'approved', email_sent_at: '2026-12-15 11:00:00', token_expires_at: '2999-01-01 00:00:00' }),
    ]);
    vi.mocked(api.denyResetRequest).mockResolvedValue({ status: 'denied' });
    vi.mocked(api.resendResetLink).mockResolvedValue({ status: 'approved', expires_at: '2999-01-01 00:00:00' });
    renderAdmin();

    fireEvent.click(within(await row(4)).getByRole('button', { name: /deny/i }));
    expect(await screen.findByRole('status')).toHaveTextContent('Denied the request for pat@example.test.');
    expect(api.denyResetRequest).toHaveBeenCalledWith(4);

    const sam = await row(5);
    expect(sam).toHaveTextContent('Link sent; works until');
    fireEvent.click(within(sam).getByRole('button', { name: /send a new link/i }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Emailed a reset link to sam@example.test.'));
    expect(api.resendResetLink).toHaveBeenCalledWith(5);
    expect(confirmSpy).toHaveBeenLastCalledWith(expect.stringMatching(/old link stops working/));
  });

  it("shows the server's error when an approval fails, and still reloads", async () => {
    vi.mocked(api.listResetRequests).mockResolvedValue([req()]);
    vi.mocked(api.approveResetRequest).mockRejectedValue(new Error('The email could not be sent'));
    renderAdmin();
    fireEvent.click(within(await row(4)).getByRole('button', { name: /approve/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The email could not be sent');
    await waitFor(() => expect(api.listResetRequests).toHaveBeenCalledTimes(2));
  });

  it('says so when the list cannot load', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listResetRequests).mockRejectedValue(new Error('offline'));
    renderAdmin();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the requests.');
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});
