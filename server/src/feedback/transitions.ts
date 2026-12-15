import type { FeedbackStatus } from './queries.js';

export const FEEDBACK_STATUSES: readonly FeedbackStatus[] = ['submitted', 'approved', 'in_progress', 'not_planned', 'fixed'];

/**
 * Moves an admin may make. Nothing moves to 'fixed' (only a deploy does that)
 * or back to 'submitted', and a 'fixed' item stays fixed.
 */
const ADMIN_MOVES: Record<FeedbackStatus, readonly FeedbackStatus[]> = {
  submitted: ['approved', 'not_planned'],
  approved: ['in_progress', 'not_planned'],
  in_progress: ['approved', 'not_planned'],
  not_planned: ['approved'],
  fixed: [],
};

export function allowedAdminMoves(from: FeedbackStatus): readonly FeedbackStatus[] {
  return ADMIN_MOVES[from];
}

/** What the feedback agent may see: approved work and work under way. */
export const AGENT_VISIBLE: readonly FeedbackStatus[] = ['approved', 'in_progress'];

/** The agent may only start approved work, or hand it back. */
const AGENT_MOVES: Record<FeedbackStatus, readonly FeedbackStatus[]> = {
  submitted: [],
  approved: ['in_progress'],
  in_progress: ['approved'],
  not_planned: [],
  fixed: [],
};

export function allowedAgentMoves(from: FeedbackStatus): readonly FeedbackStatus[] {
  return AGENT_MOVES[from];
}
