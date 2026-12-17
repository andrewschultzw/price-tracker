import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Admin from '../pages/Admin';
import ResetPasswordModal from './ResetPasswordModal';
import { generatePassword } from '../lib/password';
import * as api from '../api';
import type { User } from '../types';

vi.mock('../api');

// Made-up people only: this repo is public.
const USER: User = {
  id: 5, email: 'sam@example.com', display_name: 'Sam Example', role: 'user',
  is_active: 1, created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00', tracker_count: 2,
};

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 0 });
});

describe('generatePassword', () => {
  it('makes a long password from look-alike-free characters, different each time', () => {
    const a = generatePassword();
    const b = generatePassword();
    expect(a).toHaveLength(16);
    expect(a).toMatch(/^[A-HJ-NP-Za-km-z2-9]+$/);
    expect(a).not.toBe(b);
  });
});

describe('ResetPasswordModal', () => {
  it('sets the password, then shows it once for copying', async () => {
    vi.mocked(api.resetUserPassword).mockResolvedValue({ success: true });
    const onClose = vi.fn();
    render(<ResetPasswordModal user={USER} onClose={onClose} />);

    type('New password', 'Temp-pass-1234');
    type('Confirm password', 'Temp-pass-1234');
    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));

    await waitFor(() => expect(screen.getByTestId('temp-password')).toHaveTextContent('Temp-pass-1234'));
    expect(api.resetUserPassword).toHaveBeenCalledWith(5, 'Temp-pass-1234');
    expect(screen.getByRole('status')).toHaveTextContent('Password reset for Sam Example');
    // The form is gone: the password cannot be sent twice by accident.
    expect(screen.queryByLabelText('New password')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('fills both fields when you generate one, and sends that password', async () => {
    vi.mocked(api.resetUserPassword).mockResolvedValue({ success: true });
    render(<ResetPasswordModal user={USER} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    const generated = (screen.getByLabelText('New password') as HTMLInputElement).value;
    expect(generated).toHaveLength(16);
    expect((screen.getByLabelText('Confirm password') as HTMLInputElement).value).toBe(generated);

    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    await waitFor(() => expect(screen.getByTestId('temp-password')).toHaveTextContent(generated));
    expect(api.resetUserPassword).toHaveBeenCalledWith(5, generated);
  });

  it('copies the password to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<ResetPasswordModal user={USER} onClose={vi.fn()} />);

    type('New password', 'Temp-pass-1234');
    fireEvent.click(screen.getByRole('button', { name: /Copy/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Temp-pass-1234'));
  });

  it('shows an error and keeps the form when the server refuses', async () => {
    vi.mocked(api.resetUserPassword).mockRejectedValue(new Error('Request failed: 500'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ResetPasswordModal user={USER} onClose={vi.fn()} />);

    type('New password', 'Temp-pass-1234');
    type('Confirm password', 'Temp-pass-1234');
    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('could not be reset'));
    expect(screen.queryByTestId('temp-password')).toBeNull();
    expect((screen.getByLabelText('New password') as HTMLInputElement).value).toBe('Temp-pass-1234');
  });

  it('stays open on Escape and backdrop clicks while the password is shown', async () => {
    vi.mocked(api.resetUserPassword).mockResolvedValue({ success: true });
    const onClose = vi.fn();
    render(<ResetPasswordModal user={USER} onClose={onClose} />);
    type('New password', 'Temp-pass-1234');
    type('Confirm password', 'Temp-pass-1234');
    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    await screen.findByTestId('temp-password');

    fireEvent.keyDown(document, { key: 'Escape' });
    const backdrop = screen.getByRole('dialog').parentElement!;
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends once and ignores Escape and backdrop while saving', async () => {
    let finish!: (v: { success: boolean }) => void;
    vi.mocked(api.resetUserPassword).mockReturnValue(new Promise(r => { finish = r; }));
    const onClose = vi.fn();
    render(<ResetPasswordModal user={USER} onClose={onClose} />);
    type('New password', 'Temp-pass-1234');
    type('Confirm password', 'Temp-pass-1234');
    const form = screen.getByRole('button', { name: 'Reset password' }).closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api.resetUserPassword).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: 'Escape' });
    const backdrop = screen.getByRole('dialog').parentElement!;
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    finish({ success: true });
    await screen.findByTestId('temp-password');
  });

  it('tells the admin when the user is gone, and when copying fails', async () => {
    const gone = Object.assign(new Error('User not found'), { status: 404 });
    vi.mocked(api.resetUserPassword).mockRejectedValue(gone);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<ResetPasswordModal user={USER} onClose={vi.fn()} />);

    type('New password', 'Temp-pass-1234');
    fireEvent.click(screen.getAllByRole('button', { name: /Copy/ })[0]);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not copy'));

    type('Confirm password', 'Temp-pass-1234');
    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    expect(await screen.findByText(/no longer exists/)).toBeInTheDocument();
  });

  it("says so when the server refuses the admin's own account", async () => {
    const own = Object.assign(new Error('You cannot reset your own password here'), { status: 409 });
    vi.mocked(api.resetUserPassword).mockRejectedValue(own);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ResetPasswordModal user={USER} onClose={vi.fn()} />);
    type('New password', 'Temp-pass-1234');
    type('Confirm password', 'Temp-pass-1234');
    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    expect(await screen.findByText('You cannot reset your own password here.')).toBeInTheDocument();
  });

  it('does not call the server for a short password or a mismatch', () => {
    render(<ResetPasswordModal user={USER} onClose={vi.fn()} />);
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));

    type('New password', 'short');
    type('Confirm password', 'short');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('at least 8 characters');

    type('New password', 'Temp-pass-1234');
    type('Confirm password', 'Temp-pass-9999');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('do not match');
    expect(api.resetUserPassword).not.toHaveBeenCalled();
  });
});

describe('Admin users list', () => {
  it('opens the dialog for the user whose key button was clicked', async () => {
    vi.mocked(api.getUsers).mockResolvedValue([USER]);
    vi.mocked(api.getInvites).mockResolvedValue([]);
    vi.mocked(api.getPausedStores).mockResolvedValue({ paused_hosts: [] });
    vi.mocked(api.listAdminFeedback).mockResolvedValue({
      counts: { submitted: 0, approved: 0, in_progress: 0, not_planned: 0, fixed: 0 }, total: 0, items: [],
    });
    render(<MemoryRouter initialEntries={['/admin']}><Admin /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'Reset password for Sam Example' }));
    expect(screen.getByRole('dialog', { name: 'Reset password' })).toHaveTextContent('sam@example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
