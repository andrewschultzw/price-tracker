import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PasswordCard } from './PasswordCard';
import * as api from '../api';

vi.mock('../api');

// Settings: change your own password. Made-up values only.

function fill(current: string, next: string, confirm = next) {
  fireEvent.change(screen.getByLabelText(/current password/i), { target: { value: current } });
  fireEvent.change(screen.getByLabelText(/^new password$/i), { target: { value: next } });
  fireEvent.change(screen.getByLabelText(/new password again/i), { target: { value: confirm } });
}
const submit = () => fireEvent.click(screen.getByRole('button', { name: /change password/i }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PasswordCard', () => {
  it('changes the password, keeping API keys unless the box is ticked', async () => {
    vi.mocked(api.changePassword).mockResolvedValue({ success: true, revoked_api_tokens: 0 });
    render(<PasswordCard />);
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    fill('old-pass-123', 'new-pass-456');
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent("Password changed. You're signed out everywhere else.");
    expect(api.changePassword).toHaveBeenCalledWith('old-pass-123', 'new-pass-456', false);
    // The fields are cleared for the next time.
    expect(screen.getByLabelText(/current password/i)).toHaveValue('');
  });

  it('revokes API keys when the box is ticked, and says so', async () => {
    vi.mocked(api.changePassword).mockResolvedValue({ success: true, revoked_api_tokens: 2 });
    render(<PasswordCard />);
    fill('old-pass-123', 'new-pass-456');
    fireEvent.click(screen.getByRole('checkbox'));
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent('your 2 API keys no longer work');
    expect(api.changePassword).toHaveBeenCalledWith('old-pass-123', 'new-pass-456', true);
  });

  it("doesn't send mismatched or short new passwords", () => {
    render(<PasswordCard />);
    fill('old-pass-123', 'new-pass-456', 'new-pass-457');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('do not match');
    fill('old-pass-123', 'short');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('at least 8 characters');
    expect(api.changePassword).not.toHaveBeenCalled();
  });

  it("shows the server's refusal and keeps what was typed", async () => {
    vi.mocked(api.changePassword).mockRejectedValue(new Error('Your current password is not right'));
    render(<PasswordCard />);
    fill('not-my-pass', 'new-pass-456');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Your current password is not right');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^new password$/i)).toHaveValue('new-pass-456');
  });
});
