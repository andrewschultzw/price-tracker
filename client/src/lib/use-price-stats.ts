import { useCallback, useEffect, useRef, useState } from 'react'
import { getTrackerPriceStats } from '../api'
import type { Tracker, TrackerPriceStats } from '../types'
import { errorText } from './error-text'

export interface PriceStats {
  /** Null until loaded, and never another tracker's. With an error, what had loaded before it. */
  stats: TrackerPriceStats | null
  error: string | null
  reload: () => Promise<void>
}

/** A tracker's price statistics, read again when its price, target, alert setting or what counts changes. */
export function usePriceStats(tracker: Tracker | null): PriceStats {
  const [loaded, setLoaded] = useState<{ id: number; stats: TrackerPriceStats | null; error: string | null } | null>(null)
  // Only the newest load may answer: a slow one is for an older price or tracker.
  const latest = useRef(0)
  const id = tracker?.id

  const reload = useCallback(async () => {
    if (id === undefined) return
    const mine = ++latest.current
    try {
      const stats = await getTrackerPriceStats(id)
      if (mine === latest.current) setLoaded({ id, stats, error: null })
    } catch (err) {
      const error = errorText(err)
      if (error !== null) console.error('price stats: load failed', { trackerId: id, error })
      // What had loaded for this tracker stays, beside the error.
      if (mine === latest.current) setLoaded(before => ({ id, stats: before?.id === id ? before.stats : null, error }))
    }
  }, [id])

  useEffect(() => {
    reload()
    return () => { latest.current++ }
  }, [reload, tracker?.last_price, tracker?.threshold_price, tracker?.low_alert_mode, tracker?.count_all_conditions,
    tracker?.below_usual_pct, tracker?.any_drop])

  const mine = loaded && loaded.id === id ? loaded : null
  return { stats: mine?.stats ?? null, error: mine?.error ?? null, reload }
}
