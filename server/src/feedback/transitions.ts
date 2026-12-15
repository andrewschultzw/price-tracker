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
