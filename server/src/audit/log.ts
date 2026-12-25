import type { Request } from 'express';
import { getDb } from '../db/connection.js';
import { logger } from '../logger.js';

/** How long audit rows are kept; the nightly sweep deletes older ones. */
export const AUDIT_RETENTION_DAYS = 365;

/** Every event the audit log records. */
export const AUDIT_EVENTS = [
  // Sign-in
  'auth.login',
  'auth.login_failed',
  'auth.logout',
  // Passwords
  'password.changed',
  'password.admin_reset',
  'password_reset.approved',
  'password_reset.denied',
  'password_reset.link_used',
  // Keys
  'api_token.created',
  'api_token.revoked',
  'api_key.shared_refused',
  'app_key.created',
  'app_key.revoked',
  // Users and invites
  'user.registered',
  'invite.created',
  'invite.used',
  'user.deactivated',
  'user.reactivated',
  'user.role_changed',
  'user.deleted',
  // Inactive accounts: the 60-day reminder sent; paused (detail 'inactive':
  // the nightly job, or 'link': the user, from the reminder); back after
  // being paused (detail: why it was paused). No addresses.
  'user.inactivity_reminded',
  'user.paused',
  'user.unpaused',
  // Admin changes to server state
  'agent_key.created',
  'agent_key.revoked',
  'browser_box.store_resumed',
] as const;

export type AuditEvent = typeof AUDIT_EVENTS[number];

/** What a row's target_id names. */
export type AuditTargetType = 'user' | 'api_token' | 'app_key' | 'invite' | 'reset_request' | 'agent_key' | 'store';

export interface AuditEntry {
  event: AuditEvent;
  /** The signed-in user who did it; null when nobody is (a failed sign-in, a reset link). */
  actorUserId?: number | null;
  targetType?: AuditTargetType | null;
  targetId?: number | null;
  /**
   * A short note the code writes (a reason, a role change "user -> admin",
   * a count, a store's host name). Never free text a client typed, and
   * never a secret.
   */
  detail?: string | null;
}

const MAX_DETAIL = 200;

/**
 * Record an event. The request gives the client's address (req.ip: the app
 * trusts one proxy hop). Never throws: a failed write is logged at error and
 * the request that triggered it carries on.
 */
export function audit(req: Pick<Request, 'ip'> | null, entry: AuditEntry): void {
  try {
    getDb().prepare(
      `INSERT INTO audit_log (actor_user_id, event, target_type, target_id, ip, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.actorUserId ?? null,
      entry.event,
      entry.targetType ?? null,
      entry.targetId ?? null,
      req?.ip ?? null,
      entry.detail == null ? null : entry.detail.slice(0, MAX_DETAIL),
    );
  } catch (err) {
    logger.error(
      { err, event: entry.event, actorUserId: entry.actorUserId ?? null, targetId: entry.targetId ?? null },
      'audit: write failed',
    );
  }
}

export interface AuditRow {
  id: number;
  created_at: string;
  actor_user_id: number | null;
  event: AuditEvent;
  target_type: AuditTargetType | null;
  target_id: number | null;
  ip: string | null;
  detail: string | null;
}

export interface AuditQuery {
  limit: number;
  offset: number;
  event?: AuditEvent;
  /** Rows this user did, or that were about them. */
  userId?: number;
  /** Count every matching row (a scan); otherwise total is null. Default true. */
  withTotal?: boolean;
}

/** A page of the log, newest first, with the total matching the filters when asked. */
export function listAudit(q: AuditQuery): { total: number | null; items: AuditRow[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.event) {
    where.push('event = ?');
    params.push(q.event);
  }
  if (q.userId !== undefined) {
    where.push("(actor_user_id = ? OR (target_type = 'user' AND target_id = ?))");
    params.push(q.userId, q.userId);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const db = getDb();
  const total = q.withTotal === false
    ? null
    : (db.prepare(`SELECT COUNT(*) AS n FROM audit_log ${clause}`).get(...params) as { n: number }).n;
  const items = db.prepare(
    `SELECT id, created_at, actor_user_id, event, target_type, target_id, ip, detail
     FROM audit_log ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
  ).all(...params, q.limit, q.offset) as AuditRow[];
  return { total, items };
}

/** Delete rows older than AUDIT_RETENTION_DAYS. Returns how many went. */
export function pruneAudit(): number {
  return getDb().prepare(
    `DELETE FROM audit_log WHERE created_at < datetime('now', ?)`,
  ).run(`-${AUDIT_RETENTION_DAYS} days`).changes;
}
