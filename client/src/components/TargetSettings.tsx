import { useState } from 'react'
import { updateTracker } from '../api'
import { errorText } from '../lib/error-text'
import { currencyFor, formatMoney } from '../lib/money'
import type { PriceStats } from '../lib/use-price-stats'
import type { Tracker } from '../types'
import { AlertRules } from './AlertRules'

interface Props extends Pick<PriceStats, 'stats'> {
  tracker: Tracker
  /** Whether some of its stores' prices aren't counted, so "ever seen" means new ones. */
  newOnly?: boolean
  /** Called with the server's updated tracker after a save. */
  onTrackerUpdated: (t: Tracker) => void
}

type LowAlertMode = 'all' | 'record_only' | 'off'
const MODE_LABELS: Record<LowAlertMode, string> = {
  all: 'Lowest in 30 days, 90 days or ever',
  record_only: 'Lowest ever only',
  off: 'Off',
}

/** What the user is told about: the target price, a price well below usual, any drop, and record lows. */
export function TargetSettings({ tracker, stats, newOnly = false, onTrackerUpdated }: Props) {
  const saved = tracker.threshold_price ? String(tracker.threshold_price) : ''
  // What was typed over the saved target, or null to show the saved one.
  const [typed, setTyped] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const currency = currencyFor(tracker.normalized_url ?? tracker.url)
  const money = (v: number | null) => (v === null ? '—' : formatMoney(v, currency))
  const target = typed ?? saved
  const changed = typed !== null && typed !== saved

  async function save(change: Partial<Tracker>) {
    setBusy(true)
    setError(null)
    try {
      onTrackerUpdated(await updateTracker(tracker.id, change))
      if ('threshold_price' in change) setTyped(null)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const days = stats ? stats.span_days + 1 : 0
  return (
    <div role="group" aria-labelledby="tell-me-when" className="space-y-4 text-sm">
      <p id="tell-me-when" className="font-medium">Tell me when the price is</p>
      <form
        onSubmit={e => { e.preventDefault(); save({ threshold_price: target.trim() ? parseFloat(target) : null }) }}
        className="flex flex-wrap items-center gap-2"
      >
        <input
          id="target-price"
          type="number"
          aria-label="Target price, or less"
          step="0.01"
          min="0.01"
          value={target}
          placeholder="No target"
          onChange={e => setTyped(e.target.value)}
          className="w-28 bg-bg border border-border rounded-lg px-3 py-1.5 font-semibold text-text focus:outline-none focus:border-primary"
        />
        <label htmlFor="target-price">or less</label>
        <button
          type="submit"
          disabled={busy || !changed}
          className="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary-dark text-white font-medium transition-colors disabled:opacity-50"
        >
          Save target
        </button>
        {tracker.threshold_price
          ? <span className="text-text-muted">Target now: <span className="font-semibold text-warning">{money(tracker.threshold_price)}</span></span>
          : null}
      </form>

      {stats?.threshold_staleness === 'stale_low' && (
        <p className="text-warning">
          Your target of {money(tracker.threshold_price)} is below {newOnly ? 'any new price' : 'anything'} seen in {days} days of tracking, so it may
          never be reached.
        </p>
      )}
      {stats?.threshold_staleness === 'stale_high' && (
        <p className="text-warning">
          Your target of {money(tracker.threshold_price)} is at or above its usual price, so it alerts you on ordinary
          days, not only at good prices.
        </p>
      )}
      {/* Only ever below today's price and the target already set (server). */}
      {stats && stats.suggested_threshold !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <span>
            Suggested target: <span className="font-semibold">{money(stats.suggested_threshold)}</span>{' '}
            <span className="text-xs text-text-muted">(it has been this low before)</span>
          </span>
          <button
            type="button"
            onClick={() => save({ threshold_price: stats.suggested_threshold })}
            disabled={busy}
            className="px-3 py-1 rounded-lg bg-surface-hover text-text hover:text-primary disabled:opacity-50"
          >
            Use it
          </button>
        </div>
      )}

      <AlertRules tracker={tracker} stats={stats} currency={currency} busy={busy} save={save} />

      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="low-alert-mode">Record lows</label>
        <select
          id="low-alert-mode"
          value={tracker.low_alert_mode ?? stats?.low_alert_mode ?? 'all'}
          disabled={busy}
          onChange={e => save({ low_alert_mode: e.target.value as LowAlertMode })}
          className="bg-bg border border-border rounded-lg px-2 py-1 max-w-full"
        >
          {(Object.keys(MODE_LABELS) as LowAlertMode[]).map(m => <option key={m} value={m}>{MODE_LABELS[m]}</option>)}
        </select>
      </div>
      {error && <p role="alert" className="text-danger bg-danger/10 rounded-lg px-3 py-2">Couldn't save. {error}</p>}
    </div>
  )
}
