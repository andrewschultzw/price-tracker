import { randomBytes } from 'crypto';
import { alertRulesResumed } from './alert-rules.js';
import { getDb } from './connection.js';
import { hashToken } from '../auth/tokens.js';
import { config } from '../config.js';
import { setSetting } from './queries.js';
import { versionForNewUser } from '../release/releases.js';

export interface User {
  id: number;
  email: string;
  password_hash: string;
  display_name: string;
  role: 'admin' | 'user';
  is_active: number;
  /** Bumped by setUserPassword; access tokens carry it as `tv`. */
  token_version: number;
  /** 1 after an admin reset, until the user picks their own password. */
  must_change_password: number;
  /** UTC "YYYY-MM-DD HH:MM:SS" of their first signed-in request on their newest day (v46); null until one. */
  last_seen_at: string | null;
  /** Set while paused for inactivity (v46): their trackers aren't checked. */
  paused_at: string | null;
  paused_reason: 'inactive' | 'link' | null;
  /** When the 60-day inactivity reminder went out (v46). */
  inactivity_reminded_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SafeUser {
  id: number;
  email: string;
  display_name: string;
  role: 'admin' | 'user';
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface AdminUserRow extends SafeUser {
  tracker_count: number;
  last_seen_at: string | null;
  paused_at: string | null;
  paused_reason: 'inactive' | 'link' | null;
}

export interface InviteCode {
  id: number;
  code: string;
  /** Null once the user who made it was deleted (v43). */
  created_by: number | null;
  used_by: number | null;
  expires_at: string | null;
  created_at: string;
}

// --- Users ---

export function getUserByEmail(email: string): User | undefined {
  return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email) as User | undefined;
}

export function getUserById(id: number): User | undefined {
  return getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as User | undefined;
}

export function getSafeUserById(id: number): SafeUser | undefined {
  return getDb().prepare(
    'SELECT id, email, display_name, role, is_active, created_at, updated_at FROM users WHERE id = ?'
  ).get(id) as SafeUser | undefined;
}

export function createUser(data: {
  email: string;
  password_hash: string;
  display_name: string;
  role?: 'admin' | 'user';
  /** Claimed in the same transaction: if it's taken, no user is made (InviteTakenError). */
  invite_code?: string;
}): User {
  const db = getDb();
  const id = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO users (email, password_hash, display_name, role)
      VALUES (@email, @password_hash, @display_name, @role)
    `).run({
      email: data.email,
      password_hash: data.password_hash,
      display_name: data.display_name,
      role: data.role ?? 'user',
    });
    const userId = Number(result.lastInsertRowid);
    if (data.invite_code !== undefined && !markInviteUsed(data.invite_code, userId)) {
      throw new InviteTakenError();
    }
    // A new user starts having "seen" the release they joined on, so the
    // What's new card never shows them notes from before they arrived
    // (see versionForNewUser for a build whose release step failed).
    setSetting('last_seen_release', versionForNewUser(), userId);
    return userId;
  })();
  return getUserById(id)!;
}

export function getUserCount(): number {
  return (getDb().prepare('SELECT COUNT(*) as count FROM users').get() as { count: number }).count;
}

export function getAllUsers(): SafeUser[] {
  return getDb().prepare(
    'SELECT id, email, display_name, role, is_active, created_at, updated_at FROM users ORDER BY created_at DESC'
  ).all() as SafeUser[];
}

/**
 * Admin users list with per-user tracker count. Left join so users with
 * zero trackers still appear (COUNT returns 0 rather than excluding them).
 */
export function getAllUsersForAdmin(): AdminUserRow[] {
  return getDb().prepare(`
    SELECT
      u.id, u.email, u.display_name, u.role, u.is_active,
      u.created_at, u.updated_at, u.last_seen_at, u.paused_at, u.paused_reason,
      COUNT(t.id) as tracker_count
    FROM users u
    LEFT JOIN trackers t ON t.user_id = u.id
    GROUP BY u.id
    ORDER BY u.created_at DESC
  `).all() as AdminUserRow[];
}

export function updateUser(id: number, data: Partial<{ role: string; is_active: number }>): SafeUser | undefined {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }
  if (fields.length === 0) return getSafeUserById(id);

  // Its items weren't checked meanwhile, as after a pause.
  if (data.is_active === 1 && getSafeUserById(id)?.is_active === 0) alertRulesResumed({ userId: id });

  fields.push("updated_at = datetime('now')");
  getDb().prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = @id`).run(values);
  return getSafeUserById(id);
}

/**
 * Delete a user and, first, their unused invites: an invite from someone who
 * no longer has an account shouldn't let anyone in later. The rest follows
 * the foreign keys (v43): invites they made that others used keep the row
 * with no inviter; the invite they signed up with goes with them.
 */
export function deleteUser(id: number): boolean {
  const db = getDb();
  return db.transaction(() => {
    db.prepare('DELETE FROM invite_codes WHERE created_by = ? AND used_by IS NULL').run(id);
    return db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  })();
}

export function getActiveAdminCount(): number {
  return (getDb().prepare(
    "SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND is_active = 1"
  ).get() as { count: number }).count;
}

/** What authMiddleware checks on every request: one primary-key read. */
export interface AuthState {
  id: number;
  email: string;
  role: 'admin' | 'user';
  is_active: number;
  token_version: number;
  must_change_password: number;
  /** For noteUserSeen (auth/last-seen.ts). */
  last_seen_at: string | null;
  paused_at: string | null;
  paused_reason: string | null;
}

export function getAuthStateById(id: number): AuthState | undefined {
  return getDb().prepare(
    `SELECT id, email, role, is_active, token_version, must_change_password,
            last_seen_at, paused_at, paused_reason
     FROM users WHERE id = ?`
  ).get(id) as AuthState | undefined;
}

/**
 * The one way a password changes. In one transaction: the new hash, a
 * token_version bump (every access token signed before it is refused at
 * once), every refresh token deleted (every session ends), and, when asked,
 * every live API key and app key revoked (the count is of API keys). Revoke keys on account recovery (an admin
 * reset, an emailed reset): anything minted with the old password is suspect.
 * `mustChange` sets must_change_password: true for a password someone else
 * picked (the admin reset), false for one the user picked.
 */
export function setUserPassword(
  id: number,
  passwordHash: string,
  opts: { revokeApiTokens: boolean; mustChange: boolean },
): { updated: boolean; revokedApiTokens: number } {
  const db = getDb();
  return db.transaction(() => {
    const result = db.prepare(
      "UPDATE users SET password_hash = ?, token_version = token_version + 1, must_change_password = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(passwordHash, opts.mustChange ? 1 : 0, id);
    if (result.changes === 0) return { updated: false, revokedApiTokens: 0 };
    db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(id);
    const revokedApiTokens = opts.revokeApiTokens
      ? db.prepare(
        'UPDATE user_api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
      ).run(Date.now(), id).changes
      : 0;
    if (opts.revokeApiTokens) {
      db.prepare('UPDATE app_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(new Date().toISOString(), id);
    }
    return { updated: true, revokedApiTokens };
  })();
}

/**
 * End every session of a user without touching the password: a token_version
 * bump (their access tokens are refused at once) and every refresh token
 * deleted. API keys are left alone. Returns whether the user exists.
 */
export function endAllSessions(id: number): boolean {
  const db = getDb();
  return db.transaction(() => {
    const result = db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(id);
    if (result.changes === 0) return false;
    db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(id);
    return true;
  })();
}

// --- Invite Codes ---

/**
 * Create a new invite code. When `expiresAt` is omitted, defaults to
 * `config.defaultInviteExpiryDays` (30) days from now. The stored format
 * is the existing project convention — ISO8601 with the trailing `Z`
 * stripped — read by `utcTimePassed` in auth.ts and by the SQLite
 * `datetime(expires_at) > datetime('now')` quota predicate. API input is
 * converted to the same shape first (`inviteExpiryInput`).
 */
export function createInviteCode(createdBy: number, expiresAt?: string): InviteCode {
  const code = randomBytes(12).toString('hex');
  const expires =
    expiresAt ??
    new Date(Date.now() + config.defaultInviteExpiryDays * 86_400_000)
      .toISOString()
      .replace('Z', '');
  const stmt = getDb().prepare(`
    INSERT INTO invite_codes (code, created_by, expires_at)
    VALUES (@code, @created_by, @expires_at)
  `);
  const result = stmt.run({
    code,
    created_by: createdBy,
    expires_at: expires,
  });
  return getDb().prepare('SELECT * FROM invite_codes WHERE id = ?').get(Number(result.lastInsertRowid)) as InviteCode;
}

export function getInviteByCode(code: string): InviteCode | undefined {
  return getDb().prepare('SELECT * FROM invite_codes WHERE code = ?').get(code) as InviteCode | undefined;
}

export function getInviteCodeById(id: number): InviteCode | undefined {
  return getDb().prepare('SELECT * FROM invite_codes WHERE id = ?').get(id) as InviteCode | undefined;
}

/**
 * Claim an invite for a user: only an unused one, in one statement, so two
 * sign-ups racing on one code can't both have it. False if it is gone
 * (revoked) or already used.
 */
export function markInviteUsed(code: string, usedBy: number): boolean {
  return getDb().prepare('UPDATE invite_codes SET used_by = ? WHERE code = ? AND used_by IS NULL').run(usedBy, code).changes === 1;
}

/** Thrown by createUser when its invite was claimed (or revoked) meanwhile; no user is made. */
export class InviteTakenError extends Error {
  constructor() {
    super('invite already used');
    this.name = 'InviteTakenError';
  }
}

export function getAllInviteCodes(): InviteCode[] {
  return getDb().prepare('SELECT * FROM invite_codes ORDER BY created_at DESC').all() as InviteCode[];
}

/**
 * Per-user invite list (newest first). Used by `/api/invites` to render
 * the user's own Invites card. Admins still use `getAllInviteCodes()`
 * via the admin route for the system-wide view.
 */
export function getInviteCodesByUser(userId: number): InviteCode[] {
  return getDb().prepare(
    `SELECT * FROM invite_codes WHERE created_by = ? ORDER BY created_at DESC`
  ).all(userId) as InviteCode[];
}

/**
 * Count invites this user currently has outstanding — unused AND not
 * expired. Used by the per-user quota check. We wrap `expires_at` in
 * SQLite's `datetime()` so the comparison is timestamp-based regardless
 * of whether the stored value was a naive ISO string (created via
 * `createInviteCode`) or some legacy format.
 */
export function countActiveInvitesByUser(userId: number): number {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS n
    FROM invite_codes
    WHERE created_by = ?
      AND used_by IS NULL
      AND (
        expires_at IS NULL
        OR datetime(expires_at) > datetime('now')
      )
  `).get(userId) as { n: number };
  return row.n ?? 0;
}

export function deleteInviteCode(id: number): boolean {
  const result = getDb().prepare('DELETE FROM invite_codes WHERE id = ? AND used_by IS NULL').run(id);
  return result.changes > 0;
}

// --- Refresh Tokens ---

// A session is the chain of refresh tokens one sign-in rotates through; they
// share a session_id (v40). Access tokens carry it as `sid` and are accepted
// only while the session has a live refresh token (sessionIsLive).
//
// expires_at is always written by toISOString() ("2027-01-18T03:04:05.000Z"),
// a fixed-width UTC string, so comparing it as text with another
// toISOString() value orders it by time. SQLite's datetime('now') is
// "2027-01-18 03:04:05": a different shape whose space sorts before the
// ISO "T", so it sorted before every ISO value of the same day, and
// `expires_at <= datetime('now')` kept tokens up to a day past expiry.

/** The ISO form expires_at is stored in, for comparing like with like. */
function isoAt(now: number): string {
  return new Date(now).toISOString();
}

export function storeRefreshToken(userId: number, token: string, expiresAt: string, sessionId: string): void {
  const tokenHash = hashToken(token);
  getDb().prepare(`
    INSERT INTO refresh_tokens (user_id, token_hash, expires_at, session_id)
    VALUES (?, ?, ?, ?)
  `).run(userId, tokenHash, expiresAt, sessionId);
}

/**
 * Rotation: the old refresh token is deleted and the new one stored in the
 * same session, in one transaction, so the session never has no row. The
 * new row keeps the old token's hash (rotated_from) for logout to find the
 * session by (sessionReplacingToken).
 */
export function rotateRefreshToken(
  old: { id: number; tokenHash: string }, userId: number, token: string, expiresAt: string, sessionId: string,
): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM refresh_tokens WHERE id = ?').run(old.id);
    db.prepare(`
      INSERT INTO refresh_tokens (user_id, token_hash, expires_at, session_id, rotated_from)
      VALUES (?, ?, ?, ?, ?)
    `).run(userId, hashToken(token), expiresAt, sessionId, old.tokenHash);
  })();
}

/**
 * The session whose refresh token replaced the token hashed `tokenHash`
 * (rotated_from), for logout only: a browser whose renewal reply never
 * arrived still holds the replaced token. One hop: the replacement's own
 * replacement no longer carries it. Never a way to renew.
 */
export function sessionReplacingToken(tokenHash: string): { userId: number; sessionId: string } | undefined {
  const row = getDb().prepare(
    'SELECT user_id, session_id FROM refresh_tokens WHERE rotated_from = ? LIMIT 1'
  ).get(tokenHash) as { user_id: number; session_id: string | null } | undefined;
  return row?.session_id ? { userId: row.user_id, sessionId: row.session_id } : undefined;
}

export interface StoredRefreshToken {
  id: number;
  user_id: number;
  expires_at: string;
  /** Null only for a row an older build wrote; every start fills those (fillSessionIds). */
  session_id: string | null;
}

export function getRefreshTokenByHash(tokenHash: string): StoredRefreshToken | undefined {
  return getDb().prepare(
    'SELECT id, user_id, expires_at, session_id FROM refresh_tokens WHERE token_hash = ?'
  ).get(tokenHash) as StoredRefreshToken | undefined;
}

/**
 * Whether the session `sessionId` of `userId` is still live: it has a
 * refresh token that hasn't expired. Logout, an admin reset, deactivation,
 * endAllSessions and the expiry cleanup all end a session by deleting its
 * rows; the expiry check here covers the time until the cleanup runs.
 */
export function sessionIsLive(sessionId: string, userId: number, now: number = Date.now()): boolean {
  return getDb().prepare(
    'SELECT 1 FROM refresh_tokens WHERE session_id = ? AND user_id = ? AND expires_at > ? LIMIT 1'
  ).get(sessionId, userId, isoAt(now)) !== undefined;
}

/**
 * End one session of one user: every refresh token in it. Matching the user
 * too means a session id alone can never end someone else's session.
 * Returns how many rows went.
 */
export function deleteSession(sessionId: string, userId: number): number {
  return getDb().prepare('DELETE FROM refresh_tokens WHERE session_id = ? AND user_id = ?')
    .run(sessionId, userId).changes;
}

export function deleteRefreshToken(id: number): void {
  getDb().prepare('DELETE FROM refresh_tokens WHERE id = ?').run(id);
}

export function deleteAllRefreshTokensForUser(userId: number): void {
  getDb().prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(userId);
}

/** Delete refresh tokens whose expiry has passed (at `now` exactly counts). */
export function deleteExpiredRefreshTokens(now: number = Date.now()): number {
  return getDb().prepare('DELETE FROM refresh_tokens WHERE expires_at <= ?').run(isoAt(now)).changes;
}

/**
 * Give every refresh token with no session id its own (v40, and every
 * start: rows an older build wrote after a rollback). Each row so far was
 * its own chain, since rotation keeps only the newest. randomblob() is
 * evaluated per row. A no-op once every row has one.
 */
export function fillSessionIds(): number {
  return getDb().prepare(
    'UPDATE refresh_tokens SET session_id = lower(hex(randomblob(16))) WHERE session_id IS NULL'
  ).run().changes;
}

// --- Orphan Assignment (first-run migration) ---

export function assignOrphanedTrackersToUser(userId: number): number {
  const result = getDb().prepare('UPDATE trackers SET user_id = ? WHERE user_id IS NULL').run(userId);
  return result.changes;
}

export function assignOrphanedSettingsToUser(userId: number): number {
  // Not the app's own date (schema.ts): it belongs to no one, and would be
  // set again, later, at the next start.
  const result = getDb().prepare(
    `UPDATE settings SET user_id = ? WHERE user_id IS NULL AND key <> 'offer_condition_since'`,
  ).run(userId);
  return result.changes;
}
