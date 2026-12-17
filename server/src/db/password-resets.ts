import { createHash, randomBytes } from 'crypto';
import { getDb } from './connection.js';
import { setUserPassword } from './user-queries.js';
import { utcTimePassed } from '../lib/utc-time.js';

/**
 * Admin-approved password resets. A user asks (by email); an admin approves;
 * a one-time link goes to the account's own stored address. The link works
 * for an hour, once, and only while the password is still the one it was
 * approved against (pw_fingerprint), so any password write kills it.
 *
 * Times are stored as UTC ISO without the "Z" (the project's shape) and
 * compared in SQL through datetime(); "now" always comes from JS, so tests
 * can move the clock.
 */

export type ResetStatus = 'pending' | 'approved' | 'denied' | 'completed' | 'expired' | 'superseded';

export interface ResetRequestRow {
  id: number;
  user_id: number;
  status: ResetStatus;
  request_count: number;
  requested_at: string;
  last_requested_at: string;
  decided_at: string | null;
  decided_by: number | null;
  token_hash: string | null;
  token_expires_at: string | null;
  pw_fingerprint: string | null;
  email_sent_at: string | null;
  closed_at: string | null;
}

/** An unanswered request expires after this long (from the first ask). */
export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** An emailed link works for this long. */
export const LINK_TTL_MS = 60 * 60 * 1000;
/** Closed requests are kept this long, then deleted (decision 6). */
export const RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

export const iso = (ms: number): string => new Date(ms).toISOString().replace('Z', '');
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A new link token: 32 random bytes, base64url (43 characters). */
export function mintToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The account a reset request names: an exact match, or else the one account
 * whose email matches without regard to case. None, several, or an inactive
 * account: undefined.
 */
export function findResetAccount(email: string): { id: number } | undefined {
  const db = getDb();
  const exact = db.prepare('SELECT id, is_active FROM users WHERE email = ?').get(email) as
    { id: number; is_active: number } | undefined;
  if (exact) return exact.is_active ? { id: exact.id } : undefined;
  const loose = db.prepare('SELECT id, is_active FROM users WHERE lower(email) = lower(?)').all(email) as
    { id: number; is_active: number }[];
  if (loose.length !== 1 || !loose[0].is_active) return undefined;
  return { id: loose[0].id };
}

/**
 * Mark a user's stale open requests expired: 7 days after the first ask,
 * pending or approved. An approved request whose link ran out stays open
 * (so the admin can send a new link) until the 7 days are up, the user asks
 * again, or someone submits with the dead link.
 */
function expireStaleForUser(userId: number, now: number): void {
  getDb().prepare(`
    UPDATE password_reset_requests
    SET status = 'expired', token_hash = NULL, closed_at = @now
    WHERE user_id = @userId AND status IN ('pending','approved')
      AND datetime(requested_at) <= datetime(@cutoff)
  `).run({ userId, now: iso(now), cutoff: iso(now - PENDING_TTL_MS) });
}

/**
 * Record a request for this user. A request already open is only counted
 * again (a live link is never touched, or anyone who knows the address could
 * kill the owner's link). An approved request whose link has run out is
 * closed as expired and a new pending one opened, so the admins hear about
 * it again. Returns the request id and whether it is new (only a new one
 * pushes the admins).
 */
export function recordResetRequest(userId: number, now = Date.now()): { id: number; created: boolean } {
  const db = getDb();
  return db.transaction(() => {
    expireStaleForUser(userId, now);
    const open = db.prepare(
      `SELECT id, status, token_expires_at FROM password_reset_requests WHERE user_id = ? AND status IN ('pending','approved')`,
    ).get(userId) as { id: number; status: ResetStatus; token_expires_at: string | null } | undefined;
    const linkRanOut = open?.status === 'approved' && open.token_expires_at !== null && utcTimePassed(open.token_expires_at, now);
    if (open && linkRanOut) {
      db.prepare(`
        UPDATE password_reset_requests SET status = 'expired', token_hash = NULL, closed_at = ?
        WHERE id = ? AND status = 'approved'
      `).run(iso(now), open.id);
    } else if (open) {
      db.prepare(
        'UPDATE password_reset_requests SET request_count = request_count + 1, last_requested_at = ? WHERE id = ?',
      ).run(iso(now), open.id);
      return { id: open.id, created: false };
    }
    const result = db.prepare(`
      INSERT INTO password_reset_requests (user_id, status, requested_at, last_requested_at)
      VALUES (?, 'pending', ?, ?)
    `).run(userId, iso(now), iso(now));
    return { id: Number(result.lastInsertRowid), created: true };
  })();
}

export function getResetRequest(id: number): ResetRequestRow | undefined {
  return getDb().prepare('SELECT * FROM password_reset_requests WHERE id = ?').get(id) as ResetRequestRow | undefined;
}

/** A request as the admin list shows it: stale open rows read as expired. */
export interface AdminResetRow {
  id: number;
  user_id: number;
  email: string;
  display_name: string;
  email_verified_at: string | null;
  status: ResetStatus;
  request_count: number;
  requested_at: string;
  last_requested_at: string;
  decided_at: string | null;
  decided_by_name: string | null;
  token_expires_at: string | null;
  email_sent_at: string | null;
}

/** An open request 7 days after the first ask reads as expired, as the sweep will mark it. */
function effectiveStatus(row: { status: ResetStatus; requested_at: string }, now: number): ResetStatus {
  const open = row.status === 'pending' || row.status === 'approved';
  if (open && utcTimePassed(row.requested_at, now - PENDING_TTL_MS)) return 'expired';
  return row.status;
}

/** `open`: pending and approved (stale ones excluded); `recent`: the last 50 of any status. */
export function listResetRequests(which: 'open' | 'recent', now = Date.now()): AdminResetRow[] {
  const rows = getDb().prepare(`
    SELECT r.id, r.user_id, u.email, u.display_name, u.email_verified_at, r.status, r.request_count,
           r.requested_at, r.last_requested_at, r.decided_at, d.display_name AS decided_by_name,
           r.token_expires_at, r.email_sent_at
    FROM password_reset_requests r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN users d ON d.id = r.decided_by
    ${which === 'open' ? `WHERE r.status IN ('pending','approved')` : ''}
    ORDER BY r.last_requested_at DESC, r.id DESC
    LIMIT 50
  `).all() as AdminResetRow[];
  const shown = rows.map(r => ({ ...r, status: effectiveStatus(r, now) }));
  return which === 'open' ? shown.filter(r => r.status === 'pending' || r.status === 'approved') : shown;
}

/** Pending requests that are not stale: the Admin badge. */
export function countPendingResetRequests(now = Date.now()): number {
  return (getDb().prepare(`
    SELECT COUNT(*) AS n FROM password_reset_requests
    WHERE status = 'pending' AND datetime(requested_at) > datetime(?)
  `).get(iso(now - PENDING_TTL_MS)) as { n: number }).n;
}

export type DecisionFailure = 'not_found' | 'conflict' | 'own_request';

/**
 * Approve a pending request (from 'pending') or replace the link of an
 * approved one (from 'approved'), minting a new token. Guarded on the
 * expected state, so two admins can't both act. Returns the token to email.
 */
export function approveResetRequest(
  id: number,
  adminId: number,
  from: 'pending' | 'approved',
  now = Date.now(),
): { ok: true; token: string; userId: number; expiresAt: string } | { ok: false; reason: DecisionFailure } {
  const db = getDb();
  return db.transaction(() => {
    const row = getResetRequest(id);
    if (!row) return { ok: false as const, reason: 'not_found' as const };
    if (row.user_id === adminId) return { ok: false as const, reason: 'own_request' as const };
    if (row.status !== from || effectiveStatus(row, now) !== from) return { ok: false as const, reason: 'conflict' as const };
    const user = db.prepare('SELECT password_hash, is_active FROM users WHERE id = ?').get(row.user_id) as
      { password_hash: string; is_active: number } | undefined;
    if (!user || !user.is_active) return { ok: false as const, reason: 'conflict' as const };
    const token = mintToken();
    const expiresAt = iso(now + LINK_TTL_MS);
    const changed = db.prepare(`
      UPDATE password_reset_requests
      SET status = 'approved', token_hash = @hash, token_expires_at = @expiresAt, pw_fingerprint = @fp,
          decided_by = @adminId, decided_at = @now, email_sent_at = NULL
      WHERE id = @id AND status = @from
    `).run({ id, from, hash: sha256(token), expiresAt, fp: sha256(user.password_hash), adminId, now: iso(now) }).changes;
    if (changed !== 1) return { ok: false as const, reason: 'conflict' as const };
    return { ok: true as const, token, userId: row.user_id, expiresAt };
  })();
}

/**
 * The email didn't go out: put an approval back to pending, but only if the
 * token is still the one minted for it (a deny or a newer link that raced in
 * is not undone).
 */
export function revertUnsentApproval(id: number, token: string): boolean {
  return getDb().prepare(`
    UPDATE password_reset_requests
    SET status = 'pending', token_hash = NULL, token_expires_at = NULL, pw_fingerprint = NULL,
        decided_by = NULL, decided_at = NULL
    WHERE id = ? AND token_hash = ?
  `).run(id, sha256(token)).changes === 1;
}

/** Record that the link went out. False when the request changed meanwhile (denied, or a newer link). */
export function markEmailSent(id: number, token: string, now = Date.now()): boolean {
  return getDb().prepare(
    `UPDATE password_reset_requests SET email_sent_at = ? WHERE id = ? AND token_hash = ? AND status = 'approved'`,
  ).run(iso(now), id, sha256(token)).changes === 1;
}

/**
 * Close every open request of this user, killing any link: for deactivation,
 * so reactivating the account can't bring an old link back. Returns how many
 * were closed.
 */
export function closeOpenResetRequests(userId: number, now = Date.now()): number {
  return getDb().prepare(`
    UPDATE password_reset_requests SET status = 'superseded', token_hash = NULL, closed_at = ?
    WHERE user_id = ? AND status IN ('pending','approved')
  `).run(iso(now), userId).changes;
}

/** Deny a pending or approved request; any link dies. */
export function denyResetRequest(
  id: number,
  adminId: number,
  now = Date.now(),
): { ok: true; userId: number } | { ok: false; reason: DecisionFailure } {
  const db = getDb();
  return db.transaction(() => {
    const row = getResetRequest(id);
    if (!row) return { ok: false as const, reason: 'not_found' as const };
    const changed = db.prepare(`
      UPDATE password_reset_requests
      SET status = 'denied', token_hash = NULL, decided_by = ?, decided_at = ?, closed_at = ?
      WHERE id = ? AND status IN ('pending','approved')
    `).run(adminId, iso(now), iso(now), id).changes;
    if (changed !== 1) return { ok: false as const, reason: 'conflict' as const };
    return { ok: true as const, userId: row.user_id };
  })();
}

export type TokenRejection = 'unknown' | 'expired' | 'superseded' | 'inactive';

/**
 * Whether a link token is live, with no change (the reset page asks before
 * the user types a password). Same checks as completion.
 */
export function checkResetToken(token: string, now = Date.now()): { ok: true; row: ResetRequestRow } | { ok: false; reason: TokenRejection; row?: ResetRequestRow } {
  const row = getDb().prepare(
    `SELECT * FROM password_reset_requests WHERE token_hash = ? AND status = 'approved'`,
  ).get(sha256(token)) as ResetRequestRow | undefined;
  if (!row) return { ok: false, reason: 'unknown' };
  if (!row.token_expires_at || utcTimePassed(row.token_expires_at, now)) return { ok: false, reason: 'expired', row };
  const user = getDb().prepare('SELECT password_hash, is_active FROM users WHERE id = ?').get(row.user_id) as
    { password_hash: string; is_active: number } | undefined;
  if (!user || !user.is_active) return { ok: false, reason: 'inactive', row };
  if (row.pw_fingerprint !== sha256(user.password_hash)) return { ok: false, reason: 'superseded', row };
  return { ok: true, row };
}

/**
 * Use a link: in one synchronous transaction, check it again, close the
 * request (guarded, so two racing submits can't both win), set the password
 * through setUserPassword (every session and API key ends; the user picked
 * this password, so must_change_password clears) and mark the email
 * verified. A dead link is closed as expired or superseded; failures are
 * returned, never thrown, so that close is kept.
 */
export function completeReset(
  token: string,
  passwordHash: string,
  now = Date.now(),
): { ok: true; requestId: number; userId: number; revokedApiTokens: number } | { ok: false; reason: TokenRejection | 'race'; requestId?: number } {
  const db = getDb();
  return db.transaction(() => {
    const check = checkResetToken(token, now);
    if (!check.ok) {
      if (check.row) {
        db.prepare(`
          UPDATE password_reset_requests SET status = ?, token_hash = NULL, closed_at = ?
          WHERE id = ? AND status = 'approved'
        `).run(check.reason === 'superseded' ? 'superseded' : 'expired', iso(now), check.row.id);
      }
      return { ok: false as const, reason: check.reason, requestId: check.row?.id };
    }
    const { row } = check;
    const closed = db.prepare(`
      UPDATE password_reset_requests SET status = 'completed', token_hash = NULL, closed_at = ?
      WHERE id = ? AND status = 'approved' AND token_hash = ?
    `).run(iso(now), row.id, sha256(token)).changes;
    if (closed !== 1) return { ok: false as const, reason: 'race' as const, requestId: row.id };
    const { revokedApiTokens } = setUserPassword(row.user_id, passwordHash, { revokeApiTokens: true, mustChange: false });
    db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?').run(iso(now), row.user_id);
    return { ok: true as const, requestId: row.id, userId: row.user_id, revokedApiTokens };
  })();
}

/** Hourly: expire stale open requests and delete closed ones past retention. */
export function sweepResetRequests(now = Date.now()): { expired: number; deleted: number } {
  const db = getDb();
  return db.transaction(() => {
    const expired = db.prepare(`
      UPDATE password_reset_requests
      SET status = 'expired', token_hash = NULL, closed_at = @now
      WHERE status IN ('pending','approved') AND datetime(requested_at) <= datetime(@cutoff)
    `).run({ now: iso(now), cutoff: iso(now - PENDING_TTL_MS) }).changes;
    const deleted = db.prepare(`
      DELETE FROM password_reset_requests
      WHERE status NOT IN ('pending','approved') AND closed_at IS NOT NULL
        AND datetime(closed_at) <= datetime(?)
    `).run(iso(now - RETENTION_MS)).changes;
    return { expired, deleted };
  })();
}
