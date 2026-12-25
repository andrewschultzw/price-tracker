import { useState } from 'react';
import { CheckCircle, KeyRound } from 'lucide-react';
import { ChangePasswordForm } from './ChangePasswordForm';

/** Settings: change your own password. */
export function PasswordCard() {
  const [done, setDone] = useState<string | null>(null);

  return (
    <section className="bg-surface border border-border rounded-xl p-4 sm:p-6">
      <div className="flex items-center gap-2 mb-2">
        <KeyRound className="w-5 h-5 text-primary" />
        <h2 className="text-lg font-semibold">Password</h2>
      </div>
      <p className="text-text-muted text-sm mb-4">
        Changing it signs you out everywhere else. This browser stays signed in.
      </p>
      {done && (
        <div role="status" className="flex items-center gap-2 bg-success/10 border border-success/30 text-success rounded-lg px-4 py-2 mb-4 text-sm">
          <CheckCircle className="w-4 h-4 shrink-0" />
          {done}
        </div>
      )}
      <ChangePasswordForm
        showRevokeOption
        onChanged={revoked => setDone(
          revoked > 0
            ? `Password changed. You're signed out everywhere else, and ${revoked === 1 ? 'your connected app needs a new key' : `your ${revoked} connected apps need new keys`}.`
            : "Password changed. You're signed out everywhere else.",
        )}
      />
    </section>
  );
}
