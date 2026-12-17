import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { BarChart3, Send } from 'lucide-react';
import { requestPasswordReset, type HttpError } from '../api';
import useTitle from '../useTitle';

/** The same words for every address: they must not say whether an account exists. */
export const RESET_REQUESTED =
  "If that account exists, an admin will review the request. If it's approved, you'll get an email with a link.";

/** Ask for a password reset. An admin approves; the link goes to the account's own address. */
export default function ForgotPassword() {
  useTitle('Forgot password');
  const [email, setEmail] = useState('');
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await requestPasswordReset(email.trim());
      setDone(true);
    } catch (err) {
      const status = (err as HttpError).status;
      setError(status === 429
        ? 'Too many requests. Please try again later.'
        : status === 400 ? 'Enter a valid email address.' : 'Something went wrong. Please try again.');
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
          <h2 className="text-lg font-semibold mb-4 text-center">Forgot your password?</h2>
          {done ? (
            <p role="status" className="text-sm text-text-muted text-center">{RESET_REQUESTED}</p>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {error && (
                <div role="alert" className="bg-danger/10 border border-danger/30 text-danger rounded-lg px-4 py-2 text-sm">{error}</div>
              )}
              <p className="text-sm text-text-muted">
                Enter your account's email. An admin reviews each request; if it's approved, a link to choose a new password is emailed to the account.
              </p>
              <div>
                <label htmlFor="fp-email" className="block text-sm font-medium text-text-muted mb-1.5">Email</label>
                <input
                  id="fp-email" type="email" required autoFocus autoComplete="email" maxLength={254}
                  value={email} onChange={e => setEmail(e.target.value)}
                  className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary"
                />
              </div>
              <button
                type="submit" disabled={submitting}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg font-medium transition-colors disabled:opacity-50"
              >
                <Send className="w-4 h-4" />
                {submitting ? 'Sending...' : 'Ask for a reset'}
              </button>
            </form>
          )}
          <p className="mt-4 text-center text-sm">
            <Link to="/login" className="text-primary hover:underline">Back to sign in</Link>
          </p>
        </div>
      </div>
    </div>
  );
}
