import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { BarChart3, LogIn } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { returnPathAfterLogin } from '../lib/safe-return-path';
import { errorText } from '../lib/error-text';

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await login(email, password);
      // Return to where ProtectedRoute intercepted (path + query preserved —
      // the share-target flow depends on the query surviving this round-trip),
      // or to ?next= when an expired session sent the user here with a full
      // page load (router state doesn't survive that). Both are treated as
      // untrusted: only same-origin relative paths get through.
      const from = (location.state as { from?: unknown } | null)?.from;
      navigate(returnPathAfterLogin(from, location.search));
    } catch (err) {
      setError(errorText(err) ?? '');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-bg flex items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <div className="flex items-center justify-center gap-2">
            <BarChart3 className="w-8 h-8 text-primary" />
            <h1 className="text-2xl font-bold text-text">Price Tracker</h1>
          </div>
          <p className="mt-3 text-text-muted">Watches the prices of things you want to buy and tells you when they drop.</p>
          <p className="mt-1 text-sm text-text-muted">Invite only.</p>
        </div>

        <div className="bg-surface border border-border rounded-xl p-6">
          <h2 className="text-lg font-semibold mb-4 text-center">Sign In</h2>

          {error && (
            <div className="bg-danger/10 border border-danger/30 text-danger rounded-lg px-4 py-2 mb-4 text-sm">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="login-email" className="block text-sm font-medium text-text-muted mb-1.5">Email</label>
              <input
                id="login-email"
                name="email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
                autoFocus
                className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary"
              />
            </div>
            <div>
              <label htmlFor="login-password" className="block text-sm font-medium text-text-muted mb-1.5">Password</label>
              <input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary"
              />
            </div>
            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg font-medium transition-colors disabled:opacity-50"
            >
              <LogIn className="w-4 h-4" />
              {submitting ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
          <p className="mt-4 text-center text-sm">
            <Link to="/forgot-password" className="text-primary hover:underline">Forgot password?</Link>
          </p>
        </div>
      </div>
    </div>
  );
}
