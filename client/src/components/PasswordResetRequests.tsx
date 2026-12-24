import { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Send, X, ShieldCheck } from 'lucide-react';
import {
  listResetRequests, approveResetRequest, resendResetLink, denyResetRequest, type ResetRequest,
} from '../api';
import { errorText } from '../lib/error-text';
import { LoadFailed } from './LoadFailed';

/** Stored UTC without the "Z" → a short local date and time. */
function when(value: string | null): string {
  if (!value) return '';
  const at = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isNaN(at.getTime()) ? value : at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function linkState(r: ResetRequest, now: number): string {
  if (r.status === 'pending') return 'Waiting for review';
  if (!r.email_sent_at) return 'Approved; the link was not sent';
  if (r.token_expires_at && Date.parse(`${r.token_expires_at}Z`) <= now) return 'Approved; the link has expired';
  return `Link sent; works until ${when(r.token_expires_at)}`;
}

/**
 * Admin: password reset requests. Approving emails a one-time link to the
 * account's own address (never to whoever asked). The list shows nothing
 * about who asked, only which account and how often.
 */
export default function PasswordResetRequests({ highlightId, onCount }: {
  highlightId: number | null;
  onCount: (pending: number) => void;
}) {
  const [requests, setRequests] = useState<ResetRequest[] | null>(null);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await listResetRequests('open');
      setRequests(list);
      setLoadError(null);
      onCount(list.filter(r => r.status === 'pending').length);
    } catch (err) {
      console.error('Failed to load password reset requests', err);
      setLoadError(errorText(err));
    }
  }, [onCount]);

  useEffect(() => { load(); }, [load]);

  const act = async (r: ResetRequest, action: 'approve' | 'resend' | 'deny') => {
    if (action === 'approve' && !confirm(`Email a password reset link to ${r.email}?`)) return;
    if (action === 'resend' && !confirm(`Email a new reset link to ${r.email}? The old link stops working.`)) return;
    if (action === 'deny' && !confirm(`Deny the reset request for ${r.email}? They are not told.`)) return;
    setBusyId(r.id);
    setError('');
    setNotice('');
    try {
      if (action === 'deny') {
        await denyResetRequest(r.id);
        setNotice(`Denied the request for ${r.email}.`);
      } else {
        await (action === 'approve' ? approveResetRequest(r.id) : resendResetLink(r.id));
        setNotice(`Emailed a reset link to ${r.email}.`);
      }
    } catch (err) {
      setError(errorText(err) ?? '');
    } finally {
      setBusyId(null);
      await load();
    }
  };

  if (requests === null && !loadError) return <div className="text-text-muted text-sm">Loading...</div>;

  const now = Date.now();
  return (
    <section className="space-y-3">
      <p className="text-sm text-text-muted">
        Someone asked to reset the password of these accounts. Approving emails a one-time link, good for an hour,
        to the account's own address; only its owner can use it. Deny anything you don't expect.
      </p>
      {loadError && <LoadFailed compact what="the requests" reason={loadError} onRetry={load} />}
      {error && <div role="alert" className="bg-danger/10 border border-danger/30 text-danger rounded-lg px-4 py-2 text-sm">{error}</div>}
      {notice && <div role="status" className="bg-success/10 border border-success/30 text-success rounded-lg px-4 py-2 text-sm">{notice}</div>}
      {requests && requests.length === 0 && <div className="text-text-muted text-sm">No open requests.</div>}
      {requests?.map(r => (
        <div
          key={r.id}
          data-testid={`reset-request-${r.id}`}
          className={`bg-surface border rounded-xl p-4 ${highlightId === r.id ? 'border-primary' : 'border-border'}`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="font-medium">
                {r.display_name} <span className="text-text-muted font-normal">#{r.id}</span>
              </div>
              <div className="text-sm text-text-muted break-all flex items-center gap-1">
                {r.email}
                {r.email_verified_at && (
                  <span title="A reset link sent to this address has been used, so its owner reads it" className="inline-flex items-center gap-0.5 text-success">
                    <ShieldCheck className="w-3.5 h-3.5" /> verified
                  </span>
                )}
              </div>
              <div className="text-xs text-text-muted mt-1">
                Asked {when(r.requested_at)}
                {r.request_count > 1 && <> · {r.request_count} times, last {when(r.last_requested_at)}</>}
              </div>
              <div className="text-xs mt-1">{linkState(r, now)}</div>
            </div>
            <div className="flex gap-2">
              {r.status === 'pending' ? (
                <button
                  onClick={() => act(r, 'approve')} disabled={busyId === r.id}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm disabled:opacity-50"
                >
                  <CheckCircle className="w-4 h-4" /> Approve
                </button>
              ) : (
                <button
                  onClick={() => act(r, 'resend')} disabled={busyId === r.id}
                  className="flex items-center gap-1.5 px-3 py-1.5 border border-border hover:bg-surface-hover rounded-lg text-sm disabled:opacity-50"
                >
                  <Send className="w-4 h-4" /> Send a new link
                </button>
              )}
              <button
                onClick={() => act(r, 'deny')} disabled={busyId === r.id}
                className="flex items-center gap-1.5 px-3 py-1.5 border border-border hover:bg-surface-hover text-danger rounded-lg text-sm disabled:opacity-50"
              >
                <X className="w-4 h-4" /> Deny
              </button>
            </div>
          </div>
        </div>
      ))}
    </section>
  );
}
