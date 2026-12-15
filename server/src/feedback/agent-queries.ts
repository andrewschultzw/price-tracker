import { getDb } from '../db/connection.js';
import type { FeedbackStatus } from './queries.js';
import { AGENT_VISIBLE, allowedAgentMoves } from './transitions.js';
import { moveFeedbackStatus, type StatusChange } from './admin-queries.js';

/**
 * What the feedback agent sees: approved and in-progress items only, and
 * no submitter identity (no user id, name or email; no event actor refs).
 * The fields are listed one by one, so a new column never leaks by default.
 */
export interface AgentFeedbackItem {
  id: number;
  status: FeedbackStatus;
  message: string;
  links: string[];
  page_path: string | null;
  admin_note: string | null;
  created_at: string;
  attachments: { file_id: string; width: number; height: number }[];
}

const VISIBLE_SQL = AGENT_VISIBLE.map(s => `'${s}'`).join(',');
// Only what the agent gets back: never user_id or anything else.
const COLUMNS = 'id, status, message, links, page_path, admin_note, created_at';

type AgentRow = Omit<AgentFeedbackItem, 'links' | 'attachments'> & { links: string };

function toAgentItems(rows: AgentRow[]): AgentFeedbackItem[] {
  if (rows.length === 0) return [];
  const atts = getDb().prepare(
    `SELECT feedback_id, file_id, width, height FROM feedback_attachments
      WHERE feedback_id IN (${rows.map(() => '?').join(',')}) ORDER BY id`,
  ).all(...rows.map(r => r.id)) as { feedback_id: number; file_id: string; width: number; height: number }[];
  return rows.map(r => ({
    id: r.id,
    status: r.status,
    message: r.message,
    links: JSON.parse(r.links) as string[],
    page_path: r.page_path,
    admin_note: r.admin_note,
    created_at: r.created_at,
    attachments: atts.filter(a => a.feedback_id === r.id).map(a => ({ file_id: a.file_id, width: a.width, height: a.height })),
  }));
}

/** Approved and in-progress items, newest first like the other lists. */
export function listFeedbackForAgent(): AgentFeedbackItem[] {
  const rows = getDb().prepare(
    `SELECT ${COLUMNS} FROM feedback WHERE status IN (${VISIBLE_SQL}) ORDER BY id DESC`,
  ).all() as AgentRow[];
  return toAgentItems(rows);
}

/** One item, if the agent may see it. */
export function getFeedbackForAgent(id: number): AgentFeedbackItem | undefined {
  const rows = getDb().prepare(
    `SELECT ${COLUMNS} FROM feedback WHERE id = ? AND status IN (${VISIBLE_SQL})`,
  ).all(id) as AgentRow[];
  return toAgentItems(rows)[0];
}

/** Whether a screenshot belongs to an item the agent may see. */
export function agentMaySeeAttachment(feedbackId: number, fileId: string): boolean {
  return getDb().prepare(
    `SELECT 1 FROM feedback_attachments a JOIN feedback f ON f.id = a.feedback_id
      WHERE a.file_id = ? AND f.id = ? AND f.status IN (${VISIBLE_SQL})`,
  ).get(fileId, feedbackId) !== undefined;
}

/**
 * The agent's status move: approved <-> in_progress only. An item the
 * agent can't see is not found, checked inside the transaction.
 */
export function changeFeedbackStatusAsAgent(id: number, to: FeedbackStatus, keyPrefix: string): StatusChange {
  return moveFeedbackStatus(id, to, { actor: 'agent', ref: keyPrefix, allowed: allowedAgentMoves, visible: AGENT_VISIBLE });
}
