// A file of its own, importing nothing: counting.ts needs it, and must not
// need queries.ts while that is still loading (it loads counting.ts).

/**
 * SQL condition on a query that names the tracker `t`: its owner is neither
 * deactivated by an admin (is_active = 0) nor paused for inactivity
 * (paused_at, v46). A tracker with no owner still runs, as before.
 */
export const OWNER_RUNS_SQL = `NOT EXISTS (
      SELECT 1 FROM users ou WHERE ou.id = t.user_id AND (ou.is_active = 0 OR ou.paused_at IS NOT NULL))`;
