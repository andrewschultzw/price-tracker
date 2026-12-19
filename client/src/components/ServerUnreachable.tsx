import { useEffect, useRef } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

/**
 * Shown instead of the login page when the page-load check got no answer
 * about the session (offline, a restart, a busy or rate-limited server): the
 * session may be fine, so the user can try again without signing in.
 */
export default function ServerUnreachable() {
  const { retryAuth } = useAuth();
  const button = useRef<HTMLButtonElement>(null);
  // Focus the one thing to do when nothing has focus: on a page load, and
  // after a failed retry (the button the user clicked went away while it
  // ran). Never take focus from anything else.
  useEffect(() => {
    if (document.activeElement === document.body || document.activeElement === null) button.current?.focus();
  }, []);
  return (
    <div className="flex flex-col items-center justify-center gap-3 h-64 text-center px-4">
      <div role="alert" className="flex flex-col gap-3">
        <p className="text-text">Couldn't check whether you're signed in.</p>
        <p className="text-sm text-text-muted">The server didn't answer, or is busy. Try again in a moment.</p>
      </div>
      <button
        ref={button}
        type="button"
        onClick={retryAuth}
        className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors"
      >
        <RefreshCw className="w-4 h-4" />
        Try again
      </button>
    </div>
  );
}
