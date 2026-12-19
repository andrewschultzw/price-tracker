import { RefreshCw } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

/**
 * Shown instead of the login page when the page-load check couldn't reach
 * the server (offline, a restart): the session may be fine, so the user can
 * try again without signing in.
 */
export default function ServerUnreachable() {
  const { retryAuth } = useAuth();
  return (
    <div role="alert" className="flex flex-col items-center justify-center gap-3 h-64 text-center px-4">
      <p className="text-text">Couldn't reach the server.</p>
      <p className="text-sm text-text-muted">Check your connection, then try again.</p>
      <button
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
