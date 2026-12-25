import { getDb } from './connection.js';
import { endAllSessions } from './user-queries.js';
import { sha256 } from './password-resets.js';
import { withPriceSource, type PriceSource } from './counting.js';
import type { TrackerUrlCondition } from './queries.js';

/**
 * Inactive accounts (spec: grokbot plans/2026-12-21-price-tracker-inactive-users.md).
 *
 * A stretch of inactivity starts at a user's last signed-in day
 * (users.last_seen_at, auth/last-seen.ts; a user who has never had one counts
 * from when the account was made), or when another app last added an item for
 * them if that is later (users.last_add_at, app-keys/adds.ts). After REMIND_AFTER_DAYS of it, one
 * reminder; after PAUSE_AFTER_DAYS, and at least PAUSE_LINK_DAYS after that
 * reminder, the account is paused. A visit starts a new stretch.
 *
 * Every write here is one guarded UPDATE that re-checks the rule it acts on,
 * so the nightly job can be rerun, and two runs can't both act on a user.
 * Times are UTC "YYYY-MM-DD HH:MM:SS", the shape of SQLite's datetime().
 */

export const REMIND_AFTER_DAYS = 60;
export const PAUSE_AFTER_DAYS = 90;
/** The reminder's pause link works this long, and the pause waits at least this long after it. */
export const PAUSE_LINK_DAYS = 30;

export function sqlTime(now: Date): string {
  return now.toISOString().replace('T', ' ').slice(0, 19);
}

const SINCE = "MAX(datetime(COALESCE(last_seen_at, created_at)), COALESCE(datetime(last_add_at), ''))";

/** Who the job may act on: not an admin, not deactivated, not already paused. */
const ELIGIBLE = `role <> 'admin' AND is_active = 1 AND paused_at IS NULL`;

/** Inactive REMIND_AFTER_DAYS, with no reminder in this stretch. Binds @now. */
const DUE_REMINDER = `${ELIGIBLE}
  AND datetime(${SINCE}) <= datetime(@now, '-${REMIND_AFTER_DAYS} days')
  AND (inactivity_reminded_at IS NULL OR datetime(inactivity_reminded_at) < datetime(${SINCE}))`;

/** Inactive PAUSE_AFTER_DAYS, reminded in this stretch at least PAUSE_LINK_DAYS ago. Binds @now. */
const DUE_PAUSE = `${ELIGIBLE}
  AND datetime(${SINCE}) <= datetime(@now, '-${PAUSE_AFTER_DAYS} days')
  AND inactivity_reminded_at IS NOT NULL
  AND datetime(inactivity_reminded_at) >= datetime(${SINCE})
  AND datetime(inactivity_reminded_at) <= datetime(@now, '-${PAUSE_LINK_DAYS} days')`;

export interface InactiveUser {
  id: number;
  email: string;
  display_name: string;
  inactivity_reminded_at: string | null;
}

export function usersDueForReminder(now: Date): InactiveUser[] {
  return getDb().prepare(
    `SELECT id, email, display_name, inactivity_reminded_at FROM users WHERE ${DUE_REMINDER} ORDER BY id`,
  ).all({ now: sqlTime(now) }) as InactiveUser[];
}

export function usersDueForPause(now: Date): InactiveUser[] {
  return getDb().prepare(
    `SELECT id, email, display_name, inactivity_reminded_at FROM users WHERE ${DUE_PAUSE} ORDER BY id`,
  ).all({ now: sqlTime(now) }) as InactiveUser[];
}

/**
 * Take this stretch's reminder for the user, with the pause link's token
 * (stored as its sha256). False when they're no longer due (a visit, an
 * admin change, or another run got there first).
 */
export function claimReminder(userId: number, token: string, now: Date): boolean {
  const expires = new Date(now.getTime() + PAUSE_LINK_DAYS * 86_400_000);
  return getDb().prepare(
    `UPDATE users SET inactivity_reminded_at = @now, pause_token_hash = @hash, pause_token_expires_at = @expires
     WHERE id = @id AND ${DUE_REMINDER}`,
  ).run({ id: userId, now: sqlTime(now), hash: sha256(token), expires: sqlTime(expires) }).changes === 1;
}

/**
 * The reminder didn't go out: give the claim back (the previous reminder
 * time, no link), so the next night tries again. Only if the claim is still
 * the one this run made.
 */
export function undoReminder(userId: number, token: string, previous: string | null, now: Date): boolean {
  return getDb().prepare(
    `UPDATE users SET inactivity_reminded_at = @previous, pause_token_hash = NULL, pause_token_expires_at = NULL
     WHERE id = @id AND inactivity_reminded_at = @now AND pause_token_hash = @hash`,
  ).run({ id: userId, previous, now: sqlTime(now), hash: sha256(token) }).changes === 1;
}

/** Pause a user the job found due (reason 'inactive'). False if they no longer are. */
export function pauseInactiveUser(userId: number, now: Date): boolean {
  return getDb().prepare(
    `UPDATE users SET paused_at = @now, paused_reason = 'inactive', pause_token_hash = NULL, pause_token_expires_at = NULL
     WHERE id = @id AND ${DUE_PAUSE}`,
  ).run({ id: userId, now: sqlTime(now) }).changes === 1;
}

/** A pause link that would work now: its user's id. Binds @hash and @now. */
const LIVE_LINK = `pause_token_hash = @hash AND datetime(pause_token_expires_at) > datetime(@now) AND ${ELIGIBLE}`;

/** Read-only: does this link still work? */
export function pauseLinkUser(token: string, now: Date = new Date()): number | null {
  const row = getDb().prepare(`SELECT id FROM users WHERE ${LIVE_LINK}`)
    .get({ hash: sha256(token), now: sqlTime(now) }) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * The user clicked "Pause my account": pause them (reason 'link'), use up the
 * link, and end every session, so a tab still signed in doesn't unpause them
 * a second later. One transaction. Their API keys are left alone: using one
 * is a visit, and unpauses them. Returns the user's id, or null when the
 * link doesn't work (unknown, expired, used, or its user is an admin,
 * deactivated or already paused).
 */
export function pauseByLink(token: string, now: Date = new Date()): number | null {
  const db = getDb();
  return db.transaction(() => {
    const params = { hash: sha256(token), now: sqlTime(now) };
    const row = db.prepare(`SELECT id FROM users WHERE ${LIVE_LINK}`).get(params) as { id: number } | undefined;
    if (!row) return null;
    const changed = db.prepare(
      `UPDATE users SET paused_at = @now, paused_reason = 'link', pause_token_hash = NULL, pause_token_expires_at = NULL
       WHERE id = @id AND ${LIVE_LINK}`,
    ).run({ ...params, id: row.id }).changes;
    if (changed !== 1) return null;
    endAllSessions(row.id);
    return row.id;
  })();
}

export interface ReminderTracker {
  name: string;
  last_price: number | null;
  threshold_price: number | null;
  url: string;
  normalized_url: string | null;
  /** The label of the store last_price is from. */
  price_condition?: TrackerUrlCondition | null;
  /** Set when last_price isn't one to buy at now (db/counting.ts PriceSource). */
  price_gap?: PriceSource['price_gap'];
}

/**
 * The user's trackers that are still watching (not marked purchased): how
 * many, and the three for the reminder: below their target first, then the
 * most recently checked.
 */
export function trackersForReminder(userId: number): { count: number; top: ReminderTracker[] } {
  const db = getDb();
  const watching = `user_id = ? AND status <> 'purchased'`;
  const all = withPriceSource(db.prepare(`
    SELECT id, name, last_price, threshold_price, url, normalized_url FROM trackers
    WHERE ${watching}
    ORDER BY last_checked_at IS NULL, datetime(last_checked_at) DESC, id
  `).all(userId) as Array<ReminderTracker & { id: number }>);
  const below = (t: ReminderTracker) =>
    !t.price_gap && t.last_price !== null && t.threshold_price !== null && t.last_price <= t.threshold_price;
  return { count: all.length, top: [...all.filter(below), ...all.filter(t => !below(t))].slice(0, 3) };
}
