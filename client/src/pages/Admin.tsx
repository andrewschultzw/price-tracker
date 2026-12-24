import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Users, Mail, Copy, Trash2, CheckCircle, Shield, ShieldOff, UserX, UserCheck, MessageSquare, KeyRound, ScrollText } from 'lucide-react';
import {
  getUsers, adminUpdateUser, adminDeleteUser,
  createInvite, getInvites, deleteInvite, listAdminFeedback, countResetRequests,
  type FeedbackCounts,
} from '../api';
import type { User, InviteCode } from '../types';
import useTitle from '../useTitle';
import { PausedStoresCard } from '../components/PausedStoresCard';
import FeedbackInbox from '../components/FeedbackInbox';
import AgentKeysPanel from '../components/AgentKeysPanel';
import ResetPasswordModal from '../components/ResetPasswordModal';
import PasswordResetRequests from '../components/PasswordResetRequests';
import AuditLog from '../components/AuditLog';
import { LoadFailed } from '../components/LoadFailed';
import { errorText } from '../lib/error-text';

export default function Admin() {
  useTitle('Admin');
  // The tab and open feedback item live in the URL (?tab=feedback&id=N), so a push can deep-link to one.
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  type Tab = 'users' | 'invites' | 'feedback' | 'resets' | 'audit';
  const tab: Tab = tabParam === 'invites' || tabParam === 'feedback' || tabParam === 'resets' || tabParam === 'audit'
    ? tabParam : 'users';
  const idParam = params.get('id');
  const validId = idParam && /^\d{1,9}$/.test(idParam) && Number(idParam) > 0 ? Number(idParam) : null;
  const feedbackId = tab === 'feedback' ? validId : null;
  // A push about a reset request deep-links here (?tab=resets&id=N).
  const resetId = tab === 'resets' ? validId : null;
  const setTab = (t: Tab) => setParams(t === 'users' ? {} : { tab: t });
  const [pendingResets, setPendingResets] = useState(0);
  const resetsReported = useRef(false);
  const onResetCount = useCallback((n: number) => {
    resetsReported.current = true;
    setPendingResets(n);
  }, []);
  const selectFeedback = (id: number | null) => setParams(id === null ? { tab: 'feedback' } : { tab: 'feedback', id: String(id) });
  const [submittedCount, setSubmittedCount] = useState(0);
  // Set once the inbox has reported counts: the up-front badge request is older than any of them.
  const inboxReported = useRef(false);
  const onFeedbackCounts = useCallback((c: FeedbackCounts) => {
    inboxReported.current = true;
    setSubmittedCount(c.submitted);
  }, []);
  const [users, setUsers] = useState<User[]>([]);
  const [invites, setInvites] = useState<InviteCode[]>([]);
  const [copied, setCopied] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [resetTarget, setResetTarget] = useState<User | null>(null);
  // Whether users and invites have ever arrived.
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadData = async () => {
    try {
      const [u, i] = await Promise.all([getUsers(), getInvites()]);
      setUsers(u);
      setInvites(i);
      setLoaded(true);
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  /** Make a change, then reload; a failure says what wasn't done. */
  const act = async (what: string, change: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await change();
    } catch (err) {
      const reason = errorText(err);
      if (reason) setActionError(`Couldn't ${what}. ${reason}`);
    }
    await loadData();
  };

  useEffect(() => { loadData(); }, []);

  // The badge shows on every tab, so ask for the counts up front.
  useEffect(() => {
    listAdminFeedback({ limit: 1 })
      .then(r => { if (!inboxReported.current) setSubmittedCount(r.counts.submitted) })
      .catch(err => console.error('Failed to load feedback counts', err));
    countResetRequests()
      .then(r => { if (!resetsReported.current) setPendingResets(r.pending) })
      .catch(err => console.error('Failed to load password reset counts', err));
  }, []);

  const handleCreateInvite = () => act('create an invite', () => createInvite());

  const handleCopyLink = (code: string, id: number) => {
    const url = `${window.location.origin}/register?code=${code}`;
    navigator.clipboard.writeText(url);
    setCopied(id);
    setTimeout(() => setCopied(null), 2000);
  };

  const handleDeleteInvite = (id: number) => act('revoke that invite', () => deleteInvite(id));

  const handleToggleActive = (user: User) => act(
    `${user.is_active ? 'deactivate' : 'activate'} ${user.display_name}`,
    () => adminUpdateUser(user.id, { is_active: user.is_active ? 0 : 1 }),
  );

  const handleToggleRole = (user: User) => act(
    `change the role of ${user.display_name}`,
    () => adminUpdateUser(user.id, { role: user.role === 'admin' ? 'user' : 'admin' }),
  );

  const handleDeleteUser = async (user: User) => {
    if (!confirm(`Delete ${user.display_name}? This will delete all their data.`)) return;
    await act(`delete ${user.display_name}`, () => adminDeleteUser(user.id));
  };

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>;
  }

  const tabClass = (t: string) =>
    `px-4 py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer ${
      tab === t ? 'bg-primary text-white' : 'text-text-muted hover:text-text hover:bg-surface-hover'
    }`;

  return (
    <div className="max-w-4xl mx-auto">
      <h1 className="text-2xl font-bold mb-6">Admin</h1>

      <PausedStoresCard />

      <div className="flex gap-2 mb-6">
        <button onClick={() => setTab('users')} className={tabClass('users')}>
          <span className="flex items-center gap-2"><Users className="w-4 h-4" /> Users</span>
        </button>
        <button onClick={() => setTab('invites')} className={tabClass('invites')}>
          <span className="flex items-center gap-2"><Mail className="w-4 h-4" /> Invites</span>
        </button>
        <button onClick={() => setTab('feedback')} className={tabClass('feedback')}>
          <span className="flex items-center gap-2">
            <MessageSquare className="w-4 h-4" /> Feedback
            {submittedCount > 0 && (
              <span
                aria-label={`${submittedCount} awaiting review`}
                className="min-w-5 h-5 px-1.5 rounded-full bg-danger text-white text-xs font-medium inline-flex items-center justify-center tabular-nums"
              >
                {submittedCount}
              </span>
            )}
          </span>
        </button>
        <button onClick={() => setTab('resets')} className={tabClass('resets')}>
          <span className="flex items-center gap-2">
            <KeyRound className="w-4 h-4" /> Password resets
            {pendingResets > 0 && (
              <span
                aria-label={`${pendingResets} reset requests awaiting review`}
                className="min-w-5 h-5 px-1.5 rounded-full bg-danger text-white text-xs font-medium inline-flex items-center justify-center tabular-nums"
              >
                {pendingResets}
              </span>
            )}
          </span>
        </button>
        <button onClick={() => setTab('audit')} className={tabClass('audit')}>
          <span className="flex items-center gap-2"><ScrollText className="w-4 h-4" /> Audit log</span>
        </button>
      </div>

      {actionError && (tab === 'users' || tab === 'invites') && (
        <p role="alert" className="mb-4 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{actionError}</p>
      )}
      {loadError && (tab === 'users' || tab === 'invites') && (
        <div className="mb-4"><LoadFailed compact what="the users and invites" reason={loadError} onRetry={loadData} /></div>
      )}

      {tab === 'audit' && <AuditLog users={users} />}

      {tab === 'resets' && <PasswordResetRequests highlightId={resetId} onCount={onResetCount} />}

      {tab === 'feedback' && (
        <>
          <FeedbackInbox selectedId={feedbackId} onSelect={selectFeedback} onCounts={onFeedbackCounts} />
          {/* Hidden, not unmounted, while an item is open: a key just created
              is shown only once, and must survive opening an item. */}
          <div hidden={feedbackId !== null}>
            <AgentKeysPanel />
          </div>
        </>
      )}

      {tab === 'users' && loaded && (
        <div className="bg-surface border border-border rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-text-muted text-left">
                <th className="px-4 py-3 font-medium">Name</th>
                <th className="px-4 py-3 font-medium">Email</th>
                <th className="px-4 py-3 font-medium">Role</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium text-right">Trackers</th>
                <th className="px-4 py-3 font-medium">Last seen</th>
                <th className="px-4 py-3 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map(user => (
                <tr key={user.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3 text-text">{user.display_name}</td>
                  <td className="px-4 py-3 text-text-muted">{user.email}</td>
                  <td className="px-4 py-3">
                    <span className={`text-xs font-medium px-2 py-1 rounded ${
                      user.role === 'admin' ? 'bg-primary/20 text-primary' : 'bg-surface-hover text-text-muted'
                    }`}>
                      {user.role}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    {/* Deactivated wins: an admin's choice, and it holds even while paused. */}
                    <span title={user.is_active && user.paused_at
                      ? `${user.paused_reason === 'link' ? 'They paused it from the reminder email' : 'Paused after 90 days unused'}: their trackers aren't checked until they next sign in`
                      : undefined}
                      className={`text-xs font-medium px-2 py-1 rounded ${
                      !user.is_active ? 'bg-danger/20 text-danger'
                        : user.paused_at ? 'bg-warning/15 text-warning' : 'bg-success/20 text-success'
                    }`}>
                      {!user.is_active ? 'Inactive' : user.paused_at ? 'Paused' : 'Active'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right text-text font-medium tabular-nums">
                    {user.tracker_count ?? 0}
                  </td>
                  <td className="px-4 py-3 text-text-muted tabular-nums">
                    {user.last_seen_at ? new Date(user.last_seen_at.replace(' ', 'T') + 'Z').toLocaleDateString() : 'Never'}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1">
                      <button onClick={() => handleToggleRole(user)}
                        title={user.role === 'admin' ? 'Demote to user' : 'Promote to admin'}
                        className="p-1.5 rounded hover:bg-surface-hover text-text-muted hover:text-text transition-colors">
                        {user.role === 'admin' ? <ShieldOff className="w-4 h-4" /> : <Shield className="w-4 h-4" />}
                      </button>
                      <button onClick={() => setResetTarget(user)}
                        title="Reset password"
                        aria-label={`Reset password for ${user.display_name}`}
                        className="p-1.5 rounded hover:bg-surface-hover text-text-muted hover:text-text transition-colors">
                        <KeyRound className="w-4 h-4" />
                      </button>
                      <button onClick={() => handleToggleActive(user)}
                        title={user.is_active ? 'Deactivate' : 'Activate'}
                        className="p-1.5 rounded hover:bg-surface-hover text-text-muted hover:text-text transition-colors">
                        {user.is_active ? <UserX className="w-4 h-4" /> : <UserCheck className="w-4 h-4" />}
                      </button>
                      <button onClick={() => handleDeleteUser(user)}
                        title="Delete user"
                        className="p-1.5 rounded hover:bg-danger/20 text-text-muted hover:text-danger transition-colors">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {resetTarget && <ResetPasswordModal user={resetTarget} onClose={() => setResetTarget(null)} />}

      {tab === 'invites' && loaded && (
        <div>
          <button onClick={handleCreateInvite}
            className="flex items-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors mb-4">
            <Mail className="w-4 h-4" />
            Generate Invite
          </button>

          <div className="bg-surface border border-border rounded-xl overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-text-muted text-left">
                  <th className="px-4 py-3 font-medium">Code</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                  <th className="px-4 py-3 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {invites.map(invite => (
                  <tr key={invite.id} className="border-b border-border last:border-0">
                    <td className="px-4 py-3 font-mono text-xs text-text">{invite.code}</td>
                    <td className="px-4 py-3">
                      <span className={`text-xs font-medium px-2 py-1 rounded ${
                        invite.used_by ? 'bg-surface-hover text-text-muted' : 'bg-success/20 text-success'
                      }`}>
                        {invite.used_by ? 'Used' : 'Available'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-text-muted">
                      {new Date(invite.created_at + 'Z').toLocaleDateString()}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1">
                        {!invite.used_by && (
                          <>
                            <button onClick={() => handleCopyLink(invite.code, invite.id)}
                              title="Copy invite link"
                              className="p-1.5 rounded hover:bg-surface-hover text-text-muted hover:text-text transition-colors">
                              {copied === invite.id ? <CheckCircle className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4" />}
                            </button>
                            <button onClick={() => handleDeleteInvite(invite.id)}
                              title="Revoke invite"
                              className="p-1.5 rounded hover:bg-danger/20 text-text-muted hover:text-danger transition-colors">
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {invites.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-text-muted">
                      No invite codes yet. Generate one to get started.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
