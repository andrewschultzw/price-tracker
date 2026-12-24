import type { FailureKind, Tracker } from '../types'

// Mirrors server/src/scraper/failure-kind.ts. Order = display order.
export const FAILURE_KIND_LABELS: Record<FailureKind, string> = {
  listing_gone: 'Page gone',
  no_price: 'No price found',
  captcha: 'Robot check',
  blocked: 'Store blocks us',
  timeout: 'Page too slow',
  network: "Couldn't load",
  not_allowed: 'Address not allowed',
  internal: 'Problem on our side',
}

const ORDER = Object.keys(FAILURE_KIND_LABELS) as FailureKind[]

/**
 * Count trackers by failure_kind for the Errors view's group-by-cause
 * badges. Trackers with no recorded kind (failures from before migration
 * v23) are counted under 'unknown'.
 */
export function countByFailureKind(trackers: Tracker[]): Array<{ kind: FailureKind | 'unknown'; label: string; count: number }> {
  const counts = new Map<FailureKind | 'unknown', number>()
  for (const t of trackers) {
    const k = t.failure_kind ?? 'unknown'
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  const out: Array<{ kind: FailureKind | 'unknown'; label: string; count: number }> = []
  for (const k of ORDER) {
    const n = counts.get(k)
    if (n) out.push({ kind: k, label: FAILURE_KIND_LABELS[k], count: n })
  }
  const unknown = counts.get('unknown')
  if (unknown) out.push({ kind: 'unknown', label: 'Other', count: unknown })
  return out
}
