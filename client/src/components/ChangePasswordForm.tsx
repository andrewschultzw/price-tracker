import { useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { changePassword } from '../api';
import { useAuth } from '../context/AuthContext';
import { errorText } from '../lib/error-text';

const inputClass =
  'w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary';

/**
 * Current password, new password twice, and (in Settings) the option to also
 * revoke API keys. Used by the Settings "Password" card and by the page a
 * user must go through after an admin reset.
 */
export function ChangePasswordForm({
  currentLabel = 'Current password',
  showRevokeOption,
  onChanged,
}: {
  currentLabel?: string;
  showRevokeOption: boolean;
  onChanged: (revokedApiTokens: number) => void | Promise<void>;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [revoke, setRevoke] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // A change that starts after a logout began could set fresh cookies after
  // it (the logout waits only for changes already under way).
  const { user, loggingOut } = useAuth();

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (loggingOut) return;
    setError('');
    if (next.length < 8) {
      setError('Your new password needs at least 8 characters.');
      return;
    }
    if (next !== confirm) {
      setError('The new passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const { revoked_api_tokens } = await changePassword(current, next, showRevokeOption && revoke);
      setCurrent('');
      setNext('');
      setConfirm('');
      setRevoke(false);
      await onChanged(revoked_api_tokens);
    } catch (err) {
      setError(errorText(err) ?? '');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {error && (
        <div role="alert" className="bg-danger/10 border border-danger/30 text-danger rounded-lg px-4 py-2 text-sm">
          {error}
        </div>
      )}
      {/* Not shown: tells a password manager which account the new password is for. */}
      {user && <input type="text" name="email" autoComplete="username" value={user.email} readOnly hidden />}
      <div>
        <label htmlFor="cp-current" className="block text-sm font-medium text-text-muted mb-1.5">{currentLabel}</label>
        <input id="cp-current" name="current_password" type="password" autoComplete="current-password" required
          value={current} onChange={e => setCurrent(e.target.value)} className={inputClass} />
      </div>
      <div>
        <label htmlFor="cp-new" className="block text-sm font-medium text-text-muted mb-1.5">New password</label>
        <input id="cp-new" name="new_password" type="password" autoComplete="new-password" required minLength={8} maxLength={200}
          value={next} onChange={e => setNext(e.target.value)} className={inputClass} />
      </div>
      <div>
        <label htmlFor="cp-confirm" className="block text-sm font-medium text-text-muted mb-1.5">New password again</label>
        <input id="cp-confirm" name="confirm_password" type="password" autoComplete="new-password" required maxLength={200}
          value={confirm} onChange={e => setConfirm(e.target.value)} className={inputClass} />
      </div>
      {showRevokeOption && (
        <label className="flex items-start gap-2 cursor-pointer">
          <input type="checkbox" checked={revoke} onChange={e => setRevoke(e.target.checked)} className="rounded mt-0.5" />
          <span className="text-sm">
            Also sign out the browser extension and other connected apps
            <span className="block text-xs text-text-muted">
              Do this if you think someone else knew your password. You'll need a new key for the extension.
            </span>
          </span>
        </label>
      )}
      <button
        type="submit"
        disabled={submitting || loggingOut}
        className="flex items-center justify-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
      >
        <KeyRound className="w-4 h-4" />
        {submitting ? 'Changing...' : 'Change password'}
      </button>
    </form>
  );
}
