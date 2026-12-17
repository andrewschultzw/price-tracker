import { useEffect, useRef, useState } from 'react';
import { Copy, KeyRound, X } from 'lucide-react';
import { resetUserPassword, type HttpError } from '../api';
import type { User } from '../types';
import { PASSWORD_MIN, generatePassword } from '../lib/password';

const field = 'block w-full mt-1 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text focus:outline-none focus:border-primary';

interface Props {
  user: User;
  onClose: () => void;
}

export default function ResetPasswordModal({ user, onClose }: Props) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once the server accepted it: the password is shown a last time here, then gone.
  const [done, setDone] = useState<string | null>(null);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const pressedOnBackdrop = useRef(false);

  // Stay open while saving (closing would hide whether it went through) and
  // while the password is shown (it is shown once): only Done closes then.
  const locked = busy || done !== null;
  useEffect(() => {
    if (locked) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, locked]);

  const generate = () => {
    const p = generatePassword();
    setPassword(p);
    setConfirm(p);
    setError(null);
    setCopied(null);
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('yes');
    } catch (err) {
      console.error('Failed to copy the temporary password', err);
      setCopied('failed');
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (password.length < PASSWORD_MIN) {
      setError(`The password must be at least ${PASSWORD_MIN} characters.`);
      return;
    }
    if (password !== confirm) {
      setError('The two passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await resetUserPassword(user.id, password);
      setDone(password);
      setPassword('');
      setConfirm('');
      setCopied(null);
    } catch (err) {
      console.error('Failed to reset a password', { userId: user.id, err });
      const status = (err as HttpError).status;
      setError(
        status === 409 ? 'You cannot reset your own password here.'
        : status === 404 ? 'That user no longer exists. Close this and reload the list.'
        : status === 429 ? 'Too many requests. Wait a moment and try again.'
        : 'The password could not be reset. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
      onMouseDown={e => { pressedOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={e => { if (pressedOnBackdrop.current && e.target === e.currentTarget && !locked) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reset-password-title"
        className="bg-surface border border-border rounded-xl p-6 w-full max-w-md max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-start justify-between mb-3">
          <h2 id="reset-password-title" className="flex items-center gap-2 text-xl font-bold text-text">
            <KeyRound className="w-5 h-5" /> Reset password
          </h2>
          <button type="button" onClick={onClose} disabled={locked} aria-label="Close" className="text-text-muted hover:text-text p-1 disabled:opacity-50">
            <X className="w-5 h-5" />
          </button>
        </div>

        {done !== null ? (
          <div>
            <p role="status" className="text-text mb-3">
              Password reset for {user.display_name}. They are signed out everywhere, and their API keys no longer work.
            </p>
            <div className="mb-4 rounded-lg border border-warning/40 bg-warning/10 p-3">
              <p className="text-sm text-warning mb-2">
                It won't be shown again. Give it to them yourself; they sign in with it.
              </p>
              <code className="block bg-bg border border-border rounded p-2 text-sm break-all mb-2" data-testid="temp-password">{done}</code>
              <button type="button" onClick={() => copy(done)} className="text-sm bg-primary text-white px-3 py-1.5 rounded-lg flex items-center gap-1 cursor-pointer">
                <Copy className="w-3 h-3" /> Copy
              </button>
              {copied === 'yes' && <p role="status" className="text-xs text-success mt-2">Copied.</p>}
              {copied === 'failed' && <p role="alert" className="text-xs text-danger mt-2">Could not copy. Select the password and copy it by hand.</p>}
            </div>
            <div className="flex justify-end">
              <button type="button" onClick={onClose} className="px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium cursor-pointer">Done</button>
            </div>
          </div>
        ) : (
          <form onSubmit={submit}>
            <p className="text-sm text-text-muted mb-3">
              Set a temporary password for {user.display_name} ({user.email}). They are signed out everywhere at once, their API keys (such as the browser extension's) stop working, and they use this password to sign in.
              {!user.is_active && ' This account is deactivated: they cannot sign in until it is activated.'}
            </p>

            <label className="block text-xs text-text-muted mb-1" htmlFor="reset-password-new">New password</label>
            <input
              id="reset-password-new"
              type="text"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={password}
              onChange={e => { setPassword(e.target.value); setCopied(null); }}
              className={`${field} font-mono`}
            />
            <div className="flex flex-wrap items-center gap-2 mt-2 mb-3">
              <button type="button" onClick={generate} className="text-sm px-3 py-1.5 border border-border rounded-lg hover:bg-surface-hover cursor-pointer">
                Generate
              </button>
              <button type="button" onClick={() => copy(password)} disabled={!password} className="text-sm px-3 py-1.5 border border-border rounded-lg hover:bg-surface-hover disabled:opacity-50 flex items-center gap-1 cursor-pointer">
                <Copy className="w-3 h-3" /> Copy
              </button>
              {copied === 'yes' && <span role="status" className="text-xs text-success">Copied.</span>}
              {copied === 'failed' && <span role="alert" className="text-xs text-danger">Could not copy.</span>}
            </div>

            <label className="block text-xs text-text-muted mb-1" htmlFor="reset-password-confirm">Confirm password</label>
            <input
              id="reset-password-confirm"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={confirm}
              onChange={e => setConfirm(e.target.value)}
              className={`${field} font-mono mb-3`}
            />

            {error && <p role="alert" className="text-sm text-danger mb-3">{error}</p>}

            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm text-text-muted hover:text-text disabled:opacity-50 cursor-pointer">Cancel</button>
              <button type="submit" disabled={busy} className="px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium disabled:opacity-50 cursor-pointer">
                {busy ? 'Resetting…' : 'Reset password'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
