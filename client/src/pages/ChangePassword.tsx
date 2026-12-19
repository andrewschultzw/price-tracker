import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { BarChart3 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ChangePasswordForm } from '../components/ChangePasswordForm';
import LogoutButton from '../components/LogoutButton';
import ServerUnreachable from '../components/ServerUnreachable';
import useTitle from '../useTitle';

/**
 * Where a user lands after an admin reset: the admin knows the temporary
 * password, so nothing else works (the server refuses with 403) until they
 * choose their own. A bare page, outside the app shell, so the shell's own
 * calls don't run here. They can only change it or sign out.
 */
export default function ChangePassword() {
  useTitle('Choose a new password');
  const { user, loading, serverUnreachable, clearMustChangePassword } = useAuth();
  const [changed, setChanged] = useState(false);

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>;
  }
  if (!user && serverUnreachable) return <ServerUnreachable />;
  if (!user) return <Navigate to="/login" replace />;
  if (changed) return <Navigate to="/" replace />;
  // Nothing to do here; the Settings card is where a signed-in user changes it.
  if (!user.must_change_password) return <Navigate to="/settings" replace />;

  return (
    <div className="min-h-screen bg-bg flex items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="flex items-center justify-center gap-2 mb-8">
          <BarChart3 className="w-8 h-8 text-primary" />
          <h1 className="text-2xl font-bold text-text">Price Tracker</h1>
        </div>

        <div className="bg-surface border border-border rounded-xl p-6">
          <h2 className="text-lg font-semibold mb-2 text-center">Choose a new password</h2>
          <p className="text-text-muted text-sm mb-4 text-center">
            An admin reset your password. Choose your own to keep going.
          </p>
          <ChangePasswordForm
            currentLabel="Temporary password"
            showRevokeOption={false}
            onChanged={() => {
              // The server has cleared the flag; no second call that could fail.
              // A no-op if a logout finished meanwhile (never brings the user back).
              setChanged(true);
              clearMustChangePassword();
            }}
          />
          {/* Only a logout that worked leaves this page (no user: the check
              above goes to /login). After a failure the session may still be
              live, and the login page would let the next person in as this
              user, so it stays here and says so. */}
          <LogoutButton
            label="Sign out"
            busyLabel="Signing out…"
            className="mt-4 w-full flex items-center justify-center gap-2 text-sm text-text-muted hover:text-text"
          />
        </div>
      </div>
    </div>
  );
}
