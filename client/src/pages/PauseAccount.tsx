import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { BarChart3, PauseCircle } from 'lucide-react';
import { checkPauseLink, confirmAccountPause, type HttpError } from '../api';
import useTitle from '../useTitle';

/** The token from `#t=...`, or null. The fragment never reaches a server or a Referer. */
function tokenFromHash(hash: string): string | null {
  const t = new URLSearchParams(hash.replace(/^#/, '')).get('t');
  return t && /^[A-Za-z0-9_-]{43}$/.test(t) ? t : null;
}

type Phase = 'checking' | 'invalid' | 'ready' | 'done';

/**
 * Where the inactivity reminder's "I don't need my account" link lands.
 * Opening it changes nothing (mail scanners follow links): the account is
 * paused only when the user presses the button.
 */
export default function PauseAccount() {
  useTitle('Pause your account');
  const location = useLocation();
  const navigate = useNavigate();
  // Read once, in the initializer: StrictMode re-runs effects, and the
  // fragment is gone from the URL after the first.
  const [token] = useState(() => tokenFromHash(location.hash));
  const [phase, setPhase] = useState<Phase>(token ? 'checking' : 'invalid');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Drop the token from the address bar and history.
  useEffect(() => {
    if (location.hash) navigate(location.pathname, { replace: true });
  }, [location.hash, location.pathname, navigate]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    checkPauseLink(token)
      .then(r => { if (!cancelled) setPhase(r.valid ? 'ready' : 'invalid'); })
      .catch(err => {
        console.error('Pause link check failed', err);
        if (cancelled) return;
        // A bad link answers 200 {valid:false}, so an error here means
        // rate-limited, offline or a server fault: the link may still be
        // good, and pressing the button checks it again.
        setError((err as HttpError).status === 429
          ? 'Too many attempts. Please try again later.'
          : "Couldn't check your link just now. You can still try.");
        setPhase('ready');
      });
    return () => { cancelled = true; };
  }, [token]);

  const handlePause = async () => {
    setError('');
    setSubmitting(true);
    try {
      await confirmAccountPause(token!);
      setPhase('done');
    } catch (err) {
      const status = (err as HttpError).status;
      if (status === 429) setError('Too many attempts. Please try again later.');
      else if (status === 400) setPhase('invalid');
      else setError('Something went wrong. Please try again.');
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
          <h2 className="text-lg font-semibold mb-4 text-center">Pause your account</h2>
          {phase === 'checking' && <p className="text-sm text-text-muted text-center">Checking your link...</p>}
          {phase === 'invalid' && (
            <p role="alert" className="text-sm text-center">
              This link is invalid or has expired. If you want to keep using Price Tracker,
              just <Link to="/login" className="text-primary hover:underline">sign in</Link>.
            </p>
          )}
          {phase === 'done' && (
            <p role="status" className="text-sm text-center">
              Your account is paused, and we've stopped checking prices. Your trackers are saved:
              {' '}<Link to="/login" className="text-primary hover:underline">signing in</Link> any time turns everything back on.
            </p>
          )}
          {phase === 'ready' && (
            <div className="space-y-4">
              {error && (
                <div role="alert" className="bg-danger/10 border border-danger/30 text-danger rounded-lg px-4 py-2 text-sm">{error}</div>
              )}
              <p className="text-sm text-text-muted">
                We'll stop checking prices and sign you out everywhere. Your trackers stay saved, and signing in any
                time turns everything back on.
              </p>
              <button
                type="button" onClick={handlePause} disabled={submitting}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg font-medium transition-colors disabled:opacity-50"
              >
                <PauseCircle className="w-4 h-4" />
                {submitting ? 'Pausing...' : 'Pause my account'}
              </button>
              <p className="text-sm text-center">
                <Link to="/login" className="text-primary hover:underline">Keep using it instead</Link>
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
