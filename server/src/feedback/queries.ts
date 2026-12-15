import { getDb } from '../db/connection.js';

export type FeedbackStatus = 'submitted' | 'approved' | 'in_progress' | 'not_planned' | 'fixed';

export interface NewAttachment { file_id: string; bytes: number; width: number; height: number }

export interface FeedbackView {
  id: number;
  message: string;
  links: string[];
  page_path: string | null;
  status: FeedbackStatus;
  admin_note: string | null;
  fixed_in: string | null;
  created_at: string;
  updated_at: string;
  attachments: { file_id: string; width: number; height: number }[];
}

interface FeedbackRow extends Omit<FeedbackView, 'links' | 'attachments'> { links: string; user_id: number }

/** Insert a submission, its screenshots and its first event, all or nothing. */
export function createFeedback(
  input: { userId: number; message: string; links: string[]; page_path: string | null; attachments: NewAttachment[] },
  nowIso: string = new Date().toISOString(),
): number {
  const db = getDb();
  return db.transaction(() => {
    const id = Number(db.prepare(
      `INSERT INTO feedback (user_id, message, links, page_path, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'submitted', ?, ?)`,
    ).run(input.userId, input.message, JSON.stringify(input.links), input.page_path, nowIso, nowIso).lastInsertRowid);
    const att = db.prepare(
      `INSERT INTO feedback_attachments (feedback_id, file_id, mime, bytes, width, height, created_at)
       VALUES (?, ?, 'image/webp', ?, ?, ?, ?)`,
    );
    for (const a of input.attachments) att.run(id, a.file_id, a.bytes, a.width, a.height, nowIso);
    db.prepare(
      `INSERT INTO feedback_events (feedback_id, actor, actor_ref, from_status, to_status, at)
       VALUES (?, 'user', ?, NULL, 'submitted', ?)`,
    ).run(id, String(input.userId), nowIso);
    return id;
  })();
}

/** How many submissions a user has made since `sinceIso`. */
export function countFeedbackSince(userId: number, sinceIso: string): number {
  return (getDb().prepare(
    'SELECT COUNT(*) AS n FROM feedback WHERE user_id = ? AND created_at > ?',
  ).get(userId, sinceIso) as { n: number }).n;
}

/** Total screenshot bytes a user has stored. */
export function userStorageBytes(userId: number): number {
  const row = getDb().prepare(
    `SELECT COALESCE(SUM(a.bytes), 0) AS n FROM feedback_attachments a
       JOIN feedback f ON f.id = a.feedback_id WHERE f.user_id = ?`,
  ).get(userId) as { n: number };
  return row.n;
}

function withAttachments(rows: FeedbackRow[]): FeedbackView[] {
  if (rows.length === 0) return [];
  const atts = getDb().prepare(
    `SELECT feedback_id, file_id, width, height FROM feedback_attachments
      WHERE feedback_id IN (${rows.map(() => '?').join(',')}) ORDER BY id`,
  ).all(...rows.map(r => r.id)) as { feedback_id: number; file_id: string; width: number; height: number }[];
  return rows.map(({ user_id: _u, links, ...r }) => ({
    ...r,
    links: JSON.parse(links) as string[],
    attachments: atts.filter(a => a.feedback_id === r.id).map(({ feedback_id: _f, ...a }) => a),
  }));
}

/** A user's own feedback, newest first. */
export function listFeedbackForUser(userId: number): FeedbackView[] {
  const rows = getDb().prepare(
    `SELECT id, user_id, message, links, page_path, status, admin_note, fixed_in, created_at, updated_at
       FROM feedback WHERE user_id = ? ORDER BY id DESC`,
  ).all(userId) as FeedbackRow[];
  return withAttachments(rows);
}

/** Who may see a screenshot: its item's owner and status. */
export function getAttachmentOwner(fileId: string): { feedback_id: number; user_id: number; status: FeedbackStatus } | undefined {
  return getDb().prepare(
    `SELECT f.id AS feedback_id, f.user_id, f.status FROM feedback_attachments a
       JOIN feedback f ON f.id = a.feedback_id WHERE a.file_id = ?`,
  ).get(fileId) as { feedback_id: number; user_id: number; status: FeedbackStatus } | undefined;
}

/** Every screenshot file id the DB knows. */
export function allAttachmentFileIds(): Set<string> {
  return new Set((getDb().prepare('SELECT file_id FROM feedback_attachments').all() as { file_id: string }[]).map(r => r.file_id));
}

/**
 * Screenshots of items closed (fixed or not planned) before `beforeIso`,
 * judged by the latest status change into a closed state.
 */
export function attachmentsClosedBefore(beforeIso: string): { id: number; file_id: string }[] {
  return getDb().prepare(
    `SELECT a.id, a.file_id FROM feedback_attachments a
       JOIN feedback f ON f.id = a.feedback_id
      WHERE f.status IN ('fixed','not_planned')
        AND (SELECT MAX(e.at) FROM feedback_events e
              WHERE e.feedback_id = f.id AND e.to_status IN ('fixed','not_planned')) < ?`,
  ).all(beforeIso) as { id: number; file_id: string }[];
}

export function deleteAttachmentRows(ids: number[]): void {
  const del = getDb().prepare('DELETE FROM feedback_attachments WHERE id = ?');
  getDb().transaction(() => { for (const id of ids) del.run(id); })();
}
