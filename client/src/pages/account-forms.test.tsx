import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { User } from '../types';
import { ChangePasswordForm } from '../components/ChangePasswordForm';
import ResetPasswordModal from '../components/ResetPasswordModal';
import ForgotPassword from './ForgotPassword';
import Login from './Login';
import Register from './Register';
import ResetPassword from './ResetPassword';
import Setup from './Setup';

// Made-up people only: this repo is public.
const SAM: User = {
  id: 5, email: 'sam@example.com', display_name: 'Sam Example', role: 'user',
  is_active: 1, created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
};

const auth = vi.hoisted(() => ({ user: null as unknown }));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: auth.user, login: vi.fn(), setUser: vi.fn(), loggingOut: false }),
}));

const show = (page: React.ReactNode, url = '/') =>
  render(<MemoryRouter initialEntries={[url]}>{page}</MemoryRouter>);

/** Finding the input by its label proves the two are tied together. */
function hints(label: string) {
  const input = screen.getByLabelText(label);
  return ['type', 'name', 'autocomplete'].map(a => input.getAttribute(a));
}

beforeEach(() => { auth.user = null; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('what the account forms tell a password manager', () => {
  it('Sign In asks for the saved account', () => {
    show(<Login />);
    expect(hints('Email')).toEqual(['email', 'email', 'username']);
    expect(hints('Password')).toEqual(['password', 'password', 'current-password']);
    expect(screen.getByLabelText('Email')).toHaveFocus();
  });

  it('Create Account offers to save a new one', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      json: async () => ({ valid: true, inviter_name: null, expires_at: null }),
    }));
    show(<Register />, '/register?code=testcode123');
    await screen.findByText('Invited');
    expect(hints('Display Name')).toEqual(['text', 'display_name', 'name']);
    expect(hints('Email')).toEqual(['email', 'email', 'username']);
    expect(hints('Password')).toEqual(['password', 'password', 'new-password']);
    expect(screen.getByLabelText('Display Name')).toHaveFocus();
  });

  it('Initial Setup offers to save a new one', () => {
    show(<Setup />, '/setup?token=testtoken123');
    expect(hints('Display Name')).toEqual(['text', 'display_name', 'name']);
    expect(hints('Email')).toEqual(['email', 'email', 'username']);
    expect(hints('Password')).toEqual(['password', 'password', 'new-password']);
    expect(screen.getByLabelText('Display Name')).toHaveFocus();
  });

  it('Change password says which account the new password is for', () => {
    auth.user = SAM;
    const { container } = show(<ChangePasswordForm showRevokeOption onChanged={vi.fn()} />);
    expect(hints('Current password')).toEqual(['password', 'current_password', 'current-password']);
    expect(hints('New password')).toEqual(['password', 'new_password', 'new-password']);
    expect(hints('New password again')).toEqual(['password', 'confirm_password', 'new-password']);

    // First in the form: managers pair a password with the username before it.
    const account = container.querySelector('form input');
    expect(account).toHaveAttribute('autocomplete', 'username');
    expect(account).toHaveAttribute('type', 'text'); // they skip type="hidden"
    expect(account).toHaveValue('sam@example.com');
    expect(account).toHaveAttribute('name', 'email');
    expect(account).toHaveAttribute('readonly');
    // For password managers only: nobody sees it or tabs to it.
    expect(account).not.toBeVisible();
  });

  it("an admin's reset of someone else's password offers nothing saved", () => {
    show(<ResetPasswordModal user={SAM} onClose={vi.fn()} />);
    for (const label of ['New password', 'Confirm password']) {
      expect(screen.getByLabelText(label)).toHaveAttribute('autocomplete', 'off');
    }
  });

  it('Forgot password offers your email address', () => {
    show(<ForgotPassword />);
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'email');
  });

  it('a reset link offers to save the new password', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ valid: true })));
    show(<ResetPassword />, `/reset-password#t=${'a'.repeat(43)}`);
    expect(await screen.findByLabelText('New password')).toHaveAttribute('autocomplete', 'new-password');
    expect(screen.getByLabelText('New password again')).toHaveAttribute('autocomplete', 'new-password');
  });
});
