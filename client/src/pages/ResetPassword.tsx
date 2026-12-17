import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { BarChart3, KeyRound } from 'lucide-react';
import { checkResetLink, completePasswordReset, type HttpError } from '../api';
import useTitle from '../useTitle';

/** The token from `#t=...`, or null. The fragment never reaches a server or a Referer. */
function tokenFromHash(hash: string): string | null {
  const t = new URLSearchParams(hash.replace(/^#/, '')).get('t');
  return t && /^[A-Za-z0-9_-]{43}$/.test(t) ? t : null;
}

type Phase = 'checking' | 'invalid' | 'ready' | 'done';

const inputClass =
  'w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary';

/** Where an emailed reset link lands: check it, then choose a new password. */
export default function ResetPassword() {
  useTitle('Choose a new password');
  const location = useLocation();
  const navigate = useNavigate();
  // Read once, in the initializer: StrictMode re-runs effects, and the
  // fragment is gone from the URL after the first.
  const [token] = useState(() => tokenFromHash(location.hash));
  const [phase, setPhase] = useState<Phase>(token ? 'checking' : 'invalid');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Drop the token from the address bar and history.
  useEffect(() => {
    if (location.hash) navigate(location.pathname, { replace: true });
  }, [location.hash, location.pathname, navigate]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    checkResetLink(token)
      .then(r => { if (!cancelled) setPhase(r.valid ? 'ready' : 'invalid'); })
      .catch(err => {
        console.error('Reset link check failed', err);
        if (cancelled) return;
        // A bad link answers 200 {valid:false}, so an error here means
        // rate-limited, offline or a server fault: the link may still be good,
        // and submitting checks it again.
        setError((err as HttpError).status === 429
          ? 'Too many attempts. Please try again later.'
          : "Couldn't check your link just now. You can still try setting a new password.");
        setPhase('ready');
      });
    return () => { cancelled = true; };
  }, [token]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 8) { setError('Your new password needs at least 8 characters.'); return; }
    if (password !== confirm) { setError('The passwords do not match.'); return; }
    setSubmitting(true);
    try {
      await completePasswordReset(token!, password);
      setPhase('done');
    } catch (err) {
      const status = (err as HttpError).status;
      if (status === 429) setError('Too many attempts. Please try again later.');
      else if (status !== 400) setError('Something went wrong. Please try again.');
      else if ((err as Error).message.includes('8 to 200')) setError('Choose a password of 8 to 200 characters.');
      else setPhase('invalid');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-bg flex items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="flex items-center justify-center gap-2 mb-8">
          <BarChart3 className="w-8 h-8 text-primary" />
          <h1 className="text-2xl font-bold text-text">Price Tracker</h1>
        </div>
        <div className="bg-surface border border-border rounded-xl p-6">
          <h2 className="text-lg font-semibold mb-4 text-center">Choose a new password</h2>
          {phase === 'checking' && <p className="text-sm text-text-muted text-center">Checking your link...</p>}
          {phase === 'invalid' && (
            <p role="alert" className="text-sm text-center">
              This link is invalid or has expired. You can{' '}
              <Link to="/forgot-password" className="text-primary hover:underline">ask for a new one</Link>.
            </p>
          )}
          {phase === 'done' && (
            <p role="status" className="text-sm text-center">
              Password changed. <Link to="/login" className="text-primary hover:underline">Sign in</Link>
            </p>
          )}
          {phase === 'ready' && (
            <form onSubmit={handleSubmit} className="space-y-4">
              {error && (
                <div role="alert" className="bg-danger/10 border border-danger/30 text-danger rounded-lg px-4 py-2 text-sm">{error}</div>
              )}
              <div>
                <label htmlFor="rp-new" className="block text-sm font-medium text-text-muted mb-1.5">New password</label>
                <input id="rp-new" type="password" required autoFocus autoComplete="new-password" minLength={8} maxLength={200}
                  value={password} onChange={e => setPassword(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label htmlFor="rp-confirm" className="block text-sm font-medium text-text-muted mb-1.5">New password again</label>
                <input id="rp-confirm" type="password" required autoComplete="new-password" maxLength={200}
                  value={confirm} onChange={e => setConfirm(e.target.value)} className={inputClass} />
              </div>
              <button
                type="submit" disabled={submitting}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg font-medium transition-colors disabled:opacity-50"
              >
                <KeyRound className="w-4 h-4" />
                {submitting ? 'Saving...' : 'Set new password'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
