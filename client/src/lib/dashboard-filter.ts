import type { Tracker } from '../types'
import { priceNow } from './condition'
import { isErrored } from './dashboard-sort'

export type DashboardFilter = 'all' | 'active' | 'below-target' | 'errors' | 'blocked' | 'paused' | 'purchased'
export type DashboardSortMode = 'smart' | 'price' | 'recent' | 'alpha'

const FILTERS: DashboardFilter[] = ['all', 'active', 'below-target', 'errors', 'blocked', 'paused', 'purchased']
const SORTS: DashboardSortMode[] = ['smart', 'price', 'recent', 'alpha']

// Shared human-readable labels — used by both the toolbar chips and the
// Dashboard empty state, so a filter name only has one spelling in the UI.
export const FILTER_LABELS: Record<DashboardFilter, string> = {
  all: 'All', active: 'Active', 'below-target': 'Below target',
  errors: 'Errors', blocked: 'Blocked', paused: 'Paused', purchased: 'Purchased',
}

export function parseFilter(raw: string | null): DashboardFilter {
  return FILTERS.includes(raw as DashboardFilter) ? (raw as DashboardFilter) : 'all'
}

export function parseSort(raw: string | null): DashboardSortMode {
  return SORTS.includes(raw as DashboardSortMode) ? (raw as DashboardSortMode) : 'smart'
}

const isBelowTarget = (t: Tracker) => {
  const price = priceNow(t)
  return !!(t.threshold_price && price && price <= t.threshold_price)
}

function matchesFilter(t: Tracker, filter: DashboardFilter): boolean {
  switch (filter) {
    case 'all': return t.status !== 'purchased'
    case 'active': return t.status === 'active' && !isErrored(t)
    case 'below-target': return isBelowTarget(t) && t.status !== 'purchased'
    case 'errors': return isErrored(t)
    // Distinct from 'errors': blocked = the retailer's WAF rejects our egress
    // IP outright. A re-check can't fix it, so it must not join the Errors
    // chip (whose "Check All Now" would pointlessly re-scrape every one).
    case 'blocked': return t.status === 'blocked'
    case 'paused': return t.status === 'paused'
    case 'purchased': return t.status === 'purchased'
  }
}

function matchesQuery(t: Tracker, q: string): boolean {
  if (!q) return true
  const needle = q.toLowerCase()
  if (t.name.toLowerCase().includes(needle)) return true
  try { return new URL(t.url).hostname.toLowerCase().includes(needle) } catch { return false }
}

/** What makes two tags the same, as on the server (server/src/db/tags.ts keyOf). */
const tagKey = (tag: string) => tag.replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\s+/g, ' ').trim().normalize('NFC').toLowerCase()

const hasTag = (t: Tracker, tag: string) => (t.tags ?? []).some(own => tagKey(own) === tagKey(tag))

/** Every tag on these items, once each, in alphabetical order. */
export function tagsIn(trackers: Tracker[]): string[] {
  const byKey = new Map<string, string>()
  for (const tag of trackers.flatMap(t => t.tags ?? [])) if (!byKey.has(tagKey(tag))) byKey.set(tagKey(tag), tag)
  return [...byKey.values()].sort((a, b) => a.localeCompare(b))
}

/**
 * The tag an address asks for (?tag=garden), spelled as on the items; one
 * that is on none stays as it came, so that the page can say so. '' for none.
 */
export function parseTag(raw: string | null, known: string[]): string {
  const asked = (raw ?? '').trim()
  return known.find(tag => tagKey(tag) === tagKey(asked)) ?? asked
}

export function filterTrackers(trackers: Tracker[], filter: DashboardFilter, query: string, tag = ''): Tracker[] {
  return trackers.filter(t => matchesFilter(t, filter) && matchesQuery(t, query.trim()) && (tag === '' || hasTag(t, tag)))
}

export function filterCounts(trackers: Tracker[]): Record<DashboardFilter, number> {
  const counts = Object.fromEntries(FILTERS.map(f => [f, 0])) as Record<DashboardFilter, number>
  for (const f of FILTERS) counts[f] = trackers.filter(t => matchesFilter(t, f)).length
  return counts
}

export function sortTrackers(trackers: Tracker[], mode: DashboardSortMode): Tracker[] {
  if (mode === 'smart') return trackers
  const copy = [...trackers]
  switch (mode) {
    case 'price':
      return copy.sort((a, b) => (priceNow(a) ?? Infinity) - (priceNow(b) ?? Infinity))
    case 'recent':
      return copy.sort((a, b) =>
        new Date(b.last_checked_at ?? 0).getTime() - new Date(a.last_checked_at ?? 0).getTime())
    case 'alpha':
      return copy.sort((a, b) => a.name.localeCompare(b.name))
  }
}
