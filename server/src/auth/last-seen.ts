import type { Request } from 'express';
import { getDb } from '../db/connection.js';
import { alertRulesResumed } from '../db/alert-rules.js';
import { audit } from '../audit/log.js';
import { logger } from '../logger.js';

/** What the sign-in check already read from the user's row (v46 columns). */
export interface SeenState {
  id: number;
  last_seen_at: string | null;
  paused_at: string | null;
  paused_reason: string | null;
}

/** SQLite's datetime('now') shape, UTC: "YYYY-MM-DD HH:MM:SS". */
function sqlTime(now: Date): string {
  return now.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * A request this user signed in for (a session cookie, their own API key or
 * the shared key) has passed every check. Records that they were here today
 * (users.last_seen_at, at most one write per user per UTC day: the row the
 * check already read says whether today is recorded) and, if they were paused
 * for inactivity, unpauses them: their trackers run again from the next tick.
 *
 * Only called once the user is known to be active: an admin-deactivated user
 * (is_active = 0) is refused before this on every path, so never unpaused;
 * both writes also require is_active = 1, in case a future caller forgets.
 * A failed write is logged and the request carries on.
 */
export function noteUserSeen(req: Pick<Request, 'ip'>, user: SeenState, now: Date = new Date()): void {
  const today = sqlTime(now).slice(0, 10);
  if (user.paused_at === null && user.last_seen_at !== null && user.last_seen_at.slice(0, 10) >= today) return;
  try {
    const db = getDb();
    const unpaused = db.transaction(() => {
      // Guarded: only a row that is paused (so a stale read audits nothing)
      // and active (so even a caller that forgot the check can't unpause a
      // deactivated user; every caller checks it today).
      const cleared = db.prepare(
        'UPDATE users SET paused_at = NULL, paused_reason = NULL WHERE id = ? AND paused_at IS NOT NULL AND is_active = 1',
      ).run(user.id).changes === 1;
      if (cleared) alertRulesResumed({ userId: user.id });
      db.prepare(
        'UPDATE users SET last_seen_at = ? WHERE id = ? AND is_active = 1 AND (last_seen_at IS NULL OR date(last_seen_at) < ?)',
      ).run(sqlTime(now), user.id, today);
      return cleared;
    })();
    if (unpaused) {
      logger.info({ userId: user.id, pausedReason: user.paused_reason }, 'user_unpaused');
      audit(req, {
        event: 'user.unpaused', actorUserId: user.id, targetType: 'user', targetId: user.id,
        detail: user.paused_reason,
      });
    }
  } catch (err) {
    logger.error({ userId: user.id, err }, 'Recording that a signed-in user was seen failed');
  }
}
