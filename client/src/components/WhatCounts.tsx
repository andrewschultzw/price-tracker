import { useState } from 'react'
import { updateTracker } from '../api'
import { CONDITION_LABELS } from '../lib/condition'
import { errorText } from '../lib/error-text'
import { currencyFor, formatMoney } from '../lib/money'
import type { Tracker } from '../types'
import { SafeLink } from './SafeLink'

interface Props {
  tracker: Tracker
  /** The switch was just turned on by relabelling its last new store: say so. */
  turnedOn: boolean
  /** The setting was saved: read the item again. */
  onChanged: () => Promise<void>
}

function host(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url }
}

/**
 * On an item with a store that isn't new: the price that isn't counted, and
 * the switch that decides it. The rule is the server's (server/src/db/counting.ts).
 */
export function WhatCounts({ tracker, turnedOn, onChanged }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const on = !!tracker.count_all_conditions
  const other = tracker.uncounted

  const toggle = async () => {
    setBusy(true)
    setError(null)
    try {
      await updateTracker(tracker.id, { count_all_conditions: on ? 0 : 1 })
      await onChanged()
    } catch (err) {
      const reason = errorText(err)
      if (reason !== null) {
        console.error('tracker detail: change failed', { trackerId: tracker.id, what: 'count_all_conditions', error: reason })
        setError(`Couldn't save. ${reason}`)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-4 border-t border-border pt-3 text-sm space-y-2">
      {other && (
        <p className="break-words">
          {CONDITION_LABELS[other.condition]}:{' '}
          <span className="font-semibold">{formatMoney(other.price, currencyFor(tracker.normalized_url ?? tracker.url))}</span>
          {' at '}
          <SafeLink href={other.url} className="text-text hover:text-primary underline">{host(other.url)}</SafeLink>
          <span className="text-text-muted">, not counted{tracker.threshold_price ? ' toward your target' : ''}</span>
        </p>
      )}
      {turnedOn && on && (
        <p role="status" className="text-warning">
          No store here is marked New any more, so this was switched on. Otherwise the item would have no price.
        </p>
      )}
      {tracker.price_gap === 'no_new_store' && (
        <p className="font-medium">Should this item's refurbished, open-box or warehouse prices count? Turn this on if so.</p>
      )}
      <label className="flex items-start gap-2 cursor-pointer text-text-muted">
        <input type="checkbox" role="switch" checked={on} disabled={busy} onChange={toggle} className="mt-0.5 w-4 h-4 accent-primary flex-shrink-0" />
        <span>Count refurbished, open-box and warehouse prices for this item</span>
      </label>
      {error && <p role="alert" className="text-danger bg-danger/10 rounded-lg px-3 py-2">{error}</p>}
    </div>
  )
}
