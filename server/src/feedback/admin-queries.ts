import { getDb } from '../db/connection.js';
import type { FeedbackStatus } from './queries.js';
import { FEEDBACK_STATUSES, allowedAdminMoves } from './transitions.js';

const PREVIEW_CHARS = 140;

export interface AdminListItem {
  id: number;
  status: FeedbackStatus;
  preview: string;
  created_at: string;
  page_path: string | null;
  submitter: string;
}

export interface AdminDetail {
  id: number;
  message: string;
  links: string[];
  page_path: string | null;
  status: FeedbackStatus;
  admin_note: string | null;
  fixed_in: string | null;
  created_at: string;
  updated_at: string;
  submitter: string;
  attachments: { file_id: string; width: number; height: number }[];
  events: { id: number; actor: string; from_status: FeedbackStatus | null; to_status: FeedbackStatus; at: string }[];
  allowed: FeedbackStatus[];
}

function preview(message: string): string {
  const flat = message.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join('')}…` : flat;
}

export function feedbackCounts(): Record<FeedbackStatus, number> {
  const counts = Object.fromEntries(FEEDBACK_STATUSES.map(s => [s, 0])) as Record<FeedbackStatus, number>;
  const rows = getDb().prepare('SELECT status, COUNT(*) AS n FROM feedback GROUP BY status').all() as { status: FeedbackStatus; n: number }[];
  for (const r of rows) counts[r.status] = r.n;
  return counts;
}

/** Newest first. `submitter` is the display name, else the email: for the admin's eyes only. */
export function listFeedbackForAdmin(opts: { status?: FeedbackStatus; limit: number; offset: number }): { total: number; items: AdminListItem[] } {
  const db = getDb();
  const where = opts.status ? 'WHERE f.status = ?' : '';
  const args = opts.status ? [opts.status] : [];
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM feedback f ${where}`).get(...args) as { n: number }).n;
  const rows = db.prepare(
    `SELECT f.id, f.status, f.message, f.created_at, f.page_path, u.display_name, u.email
       FROM feedback f JOIN users u ON u.id = f.user_id ${where}
      ORDER BY f.id DESC LIMIT ? OFFSET ?`,
  ).all(...args, opts.limit, opts.offset) as {
    id: number; status: FeedbackStatus; message: string; created_at: string; page_path: string | null;
    display_name: string | null; email: string;
  }[];
  return {
    total,
    items: rows.map(r => ({
      id: r.id,
      status: r.status,
      preview: preview(r.message),
      created_at: r.created_at,
      page_path: r.page_path,
      submitter: r.display_name?.trim() || r.email,
    })),
  };
}

export function getFeedbackForAdmin(id: number): AdminDetail | undefined {
  const db = getDb();
  const row = db.prepare(
    `SELECT f.id, f.message, f.links, f.page_path, f.status, f.admin_note, f.fixed_in, f.created_at, f.updated_at,
            u.display_name, u.email
       FROM feedback f JOIN users u ON u.id = f.user_id WHERE f.id = ?`,
  ).get(id) as (Omit<AdminDetail, 'links' | 'submitter' | 'attachments' | 'events' | 'allowed'> & {
    links: string; display_name: string | null; email: string;
  }) | undefined;
  if (!row) return undefined;
  const { links, display_name, email, ...rest } = row;
  const attachments = db.prepare(
    'SELECT file_id, width, height FROM feedback_attachments WHERE feedback_id = ? ORDER BY id',
  ).all(id) as AdminDetail['attachments'];
  const events = db.prepare(
    'SELECT id, actor, from_status, to_status, at FROM feedback_events WHERE feedback_id = ? ORDER BY id',
  ).all(id) as AdminDetail['events'];
  return {
    ...rest,
    links: JSON.parse(links) as string[],
    submitter: display_name?.trim() || email,
    attachments,
    events,
    allowed: [...allowedAdminMoves(rest.status)],
  };
}

export type StatusChange =
  | { ok: true; from: FeedbackStatus; to: FeedbackStatus }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'invalid_move'; from: FeedbackStatus; allowed: FeedbackStatus[] };

/** Who is moving an item, and what they may do. */
export interface StatusMover {
  actor: 'admin' | 'agent' | 'deploy';
  /** Stored in the event's actor_ref: the admin's user id, the agent key's prefix, or the release version. */
  ref: string;
  allowed: (from: FeedbackStatus) => readonly FeedbackStatus[];
  /** When set, an item in any other status counts as not found. */
  visible?: readonly FeedbackStatus[];
}

/**
 * A status move (the check, the update and the event) inside a transaction
 * the caller already holds. Throws when there is none, so a caller can't
 * forget it. `fixedIn` sets the item's fixed_in (the deploy's move).
 */
export function applyFeedbackStatusMove(
  id: number, to: FeedbackStatus, by: StatusMover, opts: { note?: string; fixedIn?: string } = {},
): StatusChange {
  const db = getDb();
  if (!db.inTransaction) throw new Error('applyFeedbackStatusMove must run inside a transaction');
  const row = db.prepare('SELECT status FROM feedback WHERE id = ?').get(id) as { status: FeedbackStatus } | undefined;
  if (!row || (by.visible && !by.visible.includes(row.status))) return { ok: false, reason: 'not_found' };
  const allowed = by.allowed(row.status);
  if (!allowed.includes(to)) return { ok: false, reason: 'invalid_move', from: row.status, allowed: [...allowed] };
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE feedback SET status = ?, admin_note = COALESCE(?, admin_note), fixed_in = COALESCE(?, fixed_in), updated_at = ?
      WHERE id = ?`,
  ).run(to, opts.note ?? null, opts.fixedIn ?? null, now, id);
  db.prepare(
    `INSERT INTO feedback_events (feedback_id, actor, actor_ref, from_status, to_status, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, by.actor, by.ref, row.status, to, now);
  return { ok: true, from: row.status, to };
}

/** A status move: the check, the update and the event in one transaction. */
export function moveFeedbackStatus(
  id: number, to: FeedbackStatus, by: StatusMover, opts: { note?: string; fixedIn?: string } = {},
): StatusChange {
  const db = getDb();
  return db.transaction(() => applyFeedbackStatusMove(id, to, by, opts))();
}

/**
 * An admin's status move. `fixedIn` is stored as the item's fixed_in, and
 * only on a move to 'fixed'.
 */
export function changeFeedbackStatus(
  id: number, to: FeedbackStatus, note: string | undefined, adminId: number, fixedIn?: string,
): StatusChange {
  return moveFeedbackStatus(id, to, { actor: 'admin', ref: String(adminId), allowed: allowedAdminMoves }, {
    note, fixedIn: to === 'fixed' ? fixedIn : undefined,
  });
}
