import { useCallback, useEffect, useRef, useState } from 'react'
import { TrendingDown } from 'lucide-react'
import { getTrackerPriceStats, updateTracker } from '../api'
import type { Tracker, TrackerPriceStats } from '../types'
import { currencyFor, formatMoney } from '../lib/money'
import { errorText } from '../lib/error-text'
import { LoadFailed } from './LoadFailed'

interface Props {
  tracker: Tracker
  /** Called with the server's updated tracker after Apply / mode changes. */
  onTrackerUpdated: (t: Tracker) => void
}

const MODE_LABELS: Record<'all' | 'record_only' | 'off', string> = {
  all: 'All record lows (30d / 90d / all-time)',
  record_only: 'All-time lows only',
  off: 'Off',
}

function money(v: number | null, currency: string): string {
  return v === null ? '—' : formatMoney(v, currency)
}

/**
 * Price Context (deal-intelligence phase 1): windowed min/median from the
 * tracker's own history, where today's price sits, a suggested threshold,
 * and the record-low alert mode. Hidden entirely until the tracker has any
 * history span (brand-new trackers have nothing useful to say).
 */
export function PriceContextCard({ tracker, onTrackerUpdated }: Props) {
  const [stats, setStats] = useState<TrackerPriceStats | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  // Only the newest load may answer: a slow one is for an older price or tracker.
  const latest = useRef(0)

  const load = useCallback(() => {
    const mine = ++latest.current
    return getTrackerPriceStats(tracker.id).then(
      s => { if (mine === latest.current) { setStats(s); setLoadError(null) } },
      err => { if (mine === latest.current) setLoadError(errorText(err)) },
    )
  }, [tracker.id])

  useEffect(() => {
    load()
    return () => { latest.current++ }
    // Re-fetch when the visible price, threshold or alert mode changes (post-check/apply/save).
  }, [load, tracker.last_price, tracker.threshold_price, tracker.low_alert_mode])

  if (loadError && !stats) {
    return <div className="mb-6"><LoadFailed compact what="the price context" reason={loadError} onRetry={load} /></div>
  }
  if (!stats || stats.span_days === 0) return null

  const { windows } = stats
  // The tracker's store says the currency: its key (where the link led),
  // else the link as typed.
  const currency = currencyFor(tracker.normalized_url ?? tracker.url)
  // Only ever below today's price and the target already set (server).
  const suggestionApplies = stats.suggested_threshold !== null
  const compared = stats.days_compared_90d
  // Counting today, as "6 days so far" in the advice does.
  const daysTracked = stats.span_days + 1

  async function save(change: Partial<Tracker>) {
    setBusy(true)
    setSaveError(null)
    try {
      onTrackerUpdated(await updateTracker(tracker.id, change))
    } catch (err) {
      setSaveError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function applySuggestion() {
    if (stats?.suggested_threshold == null) return
    await save({ threshold_price: stats.suggested_threshold })
  }

  const changeMode = (mode: 'all' | 'record_only' | 'off') => save({ low_alert_mode: mode })

  return (
    <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
      <div className="flex items-center gap-2 mb-3">
        <TrendingDown className="w-4 h-4 text-primary" />
        <h2 className="font-semibold">Price Context</h2>
        <span className="text-xs text-muted ml-auto">{daysTracked} days tracked</span>
      </div>

      {/* What had loaded stays, with a note: it may be for the price or target before. */}
      {loadError && (
        <div className="mb-4">
          <LoadFailed compact what="the latest price context, so this may be out of date" reason={loadError} onRetry={load} />
        </div>
      )}

      <div className="grid grid-cols-3 gap-3 mb-4 text-sm">
        {([['30 days', windows.w30], ['90 days', windows.w90], ['All-time', windows.all]] as const).map(
          ([label, w]) => (
            <div key={label} className="bg-background rounded-lg p-3">
              <div className="text-xs text-muted mb-1">{label}</div>
              <div className="font-semibold">{money(w.min, currency)}</div>
              <div className="text-xs text-muted">median {money(w.median, currency)}</div>
            </div>
          ),
        )}
      </div>

      {compared && compared.days > 1 && (
        <p className="text-sm text-muted mb-3">
          Of the last {compared.days} days with a price, it cost more than today on {compared.higher}, about the
          same on {compared.same} and less on {compared.lower}.
        </p>
      )}

      {stats.threshold_staleness === 'stale_low' && (
        <p className="text-sm text-amber-600 dark:text-amber-400 mb-3">
          Your target of {money(tracker.threshold_price, currency)} is below anything seen in{' '}
          {daysTracked} days of tracking — it may never fire.
        </p>
      )}
      {stats.threshold_staleness === 'stale_high' && (
        <p className="text-sm text-amber-600 dark:text-amber-400 mb-3">
          Your target of {money(tracker.threshold_price, currency)} is at or above its usual price, so it
          alerts you on ordinary days, not only at good prices.
        </p>
      )}

      {suggestionApplies && (
        <div className="flex items-center gap-3 mb-3">
          <span className="text-sm">
            Suggested target: <span className="font-semibold">{money(stats.suggested_threshold, currency)}</span>
            <span className="text-xs text-muted ml-1">(it has been this low before)</span>
          </span>
          <button
            onClick={applySuggestion}
            disabled={busy}
            className="text-sm px-3 py-1 rounded-lg bg-primary text-white disabled:opacity-50"
          >
            Apply
          </button>
        </div>
      )}

      <div className="flex items-center gap-2 text-sm">
        <label htmlFor="low-alert-mode" className="text-muted">
          Record-low alerts
        </label>
        <select
          id="low-alert-mode"
          value={stats.low_alert_mode}
          disabled={busy}
          onChange={e => changeMode(e.target.value as 'all' | 'record_only' | 'off')}
          className="bg-background border border-border rounded-lg px-2 py-1"
        >
          {(Object.keys(MODE_LABELS) as Array<keyof typeof MODE_LABELS>).map(m => (
            <option key={m} value={m}>{MODE_LABELS[m]}</option>
          ))}
        </select>
      </div>
      {saveError && <p role="alert" className="mt-3 text-sm text-danger">Couldn't save. {saveError}</p>}
    </div>
  )
}
