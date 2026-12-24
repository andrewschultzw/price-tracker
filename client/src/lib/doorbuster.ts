import type { Tracker } from '../types'

export type DoorbusterState = { state: 'active' | 'scheduled' | 'ended'; start: Date; end: Date }

/**
 * Where a tracker's Doorbuster window stands, or null when none is set.
 * As on the server (isDoorbusterActive in queries.ts), it counts only with
 * all three fields filled in.
 */
export function doorbusterState(tracker: Tracker, now = new Date()): DoorbusterState | null {
  if (!tracker.doorbuster_start_at || !tracker.doorbuster_end_at || !tracker.doorbuster_interval_minutes) return null
  const start = new Date(tracker.doorbuster_start_at)
  const end = new Date(tracker.doorbuster_end_at)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null
  return { state: now < start ? 'scheduled' : now <= end ? 'active' : 'ended', start, end }
}
