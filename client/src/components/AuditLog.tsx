import { useEffect, useState } from 'react';
import { AUDIT_EVENTS, listAudit, type AuditEntry, type AuditEvent } from '../api';
import type { User } from '../types';
import { errorText } from '../lib/error-text';
import { LoadFailed } from './LoadFailed';

export const AUDIT_PAGE_SIZE = 50;

/** Stored UTC without the "Z" → a short local date and time. */
function when(value: string): string {
  const at = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isNaN(at.getTime()) ? value : at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * Admin: the audit log, newest first. Read-only: sign-ins, password, key,
 * user and admin events, filtered by event and by user (who did it, or whom
 * it was about). Rows name users by id; the users list gives their names.
 */
export default function AuditLog({ users }: { users: User[] }) {
  const [event, setEvent] = useState<AuditEvent | ''>('');
  const [userId, setUserId] = useState<number | ''>('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{ total: number; items: AuditEntry[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped by "Try again".
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // The last load's error is cleared where a new load is asked for
    // (newFilter, goTo), not here.
    let current = true;
    listAudit({
      event: event || undefined,
      userId: userId === '' ? undefined : userId,
      limit: AUDIT_PAGE_SIZE,
      offset,
    })
      // A later page comes without a total: keep the one the first page of
      // these filters brought (any filter change goes back to offset 0).
      .then(r => { if (current) setPage(prev => ({ items: r.items, total: r.total ?? prev?.total ?? 0 })); })
      .catch(err => {
        console.error('Failed to load the audit log', err);
        if (current) setError(errorText(err));
      });
    return () => { current = false; };
  }, [event, userId, offset, attempt]);

  // A new filter starts from its own first page: the old filter's rows and
  // total go at once, so there's no "Older" under a total that isn't this
  // filter's until its first page (which brings the total) arrives.
  const newFilter = () => { setOffset(0); setPage(null); setError(null); };
  // Another page of the same filters.
  const goTo = (at: number) => { setOffset(at); setError(null); };

  const nameOf = (id: number | null) => {
    if (id === null) return '';
    const u = users.find(x => x.id === id);
    return u ? u.display_name : `user ${id}`;
  };
  const target = (r: AuditEntry) => {
    if (r.target_id === null) return '';
    if (r.target_type === 'user') return nameOf(r.target_id);
    return `${(r.target_type ?? '').replace('_', ' ')} ${r.target_id}`;
  };

  const select = 'bg-surface border border-border rounded-lg px-3 py-1.5 text-sm';
  const button = 'px-3 py-1.5 text-sm rounded-lg border border-border hover:bg-surface-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer';
  const total = page?.total ?? 0;
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + AUDIT_PAGE_SIZE, total);

  return (
    <section className="space-y-3">
      <p className="text-sm text-text-muted">
        Sign-ins, password and key changes, and admin actions, kept for a year. Nothing here can be changed.
      </p>
      <div className="flex flex-wrap gap-3 items-center">
        <label className="flex items-center gap-2 text-sm">
          Event
          <select
            className={select}
            value={event}
            onChange={e => { setEvent(e.target.value as AuditEvent | ''); newFilter(); }}
          >
            <option value="">All events</option>
            {AUDIT_EVENTS.map(ev => <option key={ev} value={ev}>{ev}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          User
          <select
            className={select}
            value={userId === '' ? '' : String(userId)}
            onChange={e => { setUserId(e.target.value === '' ? '' : Number(e.target.value)); newFilter(); }}
          >
            <option value="">All users</option>
            {users.map(u => <option key={u.id} value={u.id}>{u.display_name}</option>)}
          </select>
        </label>
      </div>

      {error && <LoadFailed compact what="the audit log" reason={error} onRetry={() => { setError(null); setAttempt(n => n + 1); }} />}
      {page === null && !error && <div className="text-text-muted text-sm">Loading...</div>}
      {page && page.items.length === 0 && <div className="text-text-muted text-sm">No entries.</div>}
      {page && page.items.length > 0 && (
        <div className="bg-surface border border-border rounded-xl overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-text-muted">
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-4 py-2 font-medium">Event</th>
                <th className="px-4 py-2 font-medium">By</th>
                <th className="px-4 py-2 font-medium">About</th>
                <th className="px-4 py-2 font-medium">IP</th>
                <th className="px-4 py-2 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map(r => (
                <tr key={r.id} data-testid={`audit-${r.id}`} className="border-b border-border last:border-0">
                  <td className="px-4 py-2 whitespace-nowrap">{when(r.created_at)}</td>
                  <td className="px-4 py-2 font-mono text-xs">{r.event}</td>
                  <td className="px-4 py-2">{nameOf(r.actor_user_id)}</td>
                  <td className="px-4 py-2">{target(r)}</td>
                  <td className="px-4 py-2 font-mono text-xs">{r.ip ?? ''}</td>
                  <td className="px-4 py-2 text-text-muted">{r.detail ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {page && total > 0 && (
        <div className="flex items-center justify-between text-sm text-text-muted">
          <span>{from}–{to} of {total}</span>
          <div className="flex gap-2">
            <button className={button} disabled={offset === 0} onClick={() => goTo(Math.max(0, offset - AUDIT_PAGE_SIZE))}>
              Newer
            </button>
            <button className={button} disabled={to >= total} onClick={() => goTo(offset + AUDIT_PAGE_SIZE)}>
              Older
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
