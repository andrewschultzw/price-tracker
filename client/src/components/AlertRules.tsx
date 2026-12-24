import { useState } from 'react'
import { Link } from 'react-router-dom'
import { channelName } from '../lib/alert-history'
import { formatMoney } from '../lib/money'
import type { Tracker, TrackerPriceStats } from '../types'

/** What the server takes (BELOW_USUAL_CHOICES, server/src/alerts/rules.ts). */
const CHOICES = [5, 10, 15, 20, 30]
const FIRST_CHOICE = 15

interface Props {
  tracker: Tracker
  stats: TrackerPriceStats | null
  currency: string
  /** A save is under way. */
  busy: boolean
  save: (change: Pick<Partial<Tracker>, 'below_usual_pct' | 'any_drop'>) => void
}

/** Two more ways to be told: well below the usual price, and any drop. */
export function AlertRules({ tracker, stats, currency, busy, save }: Props) {
  const pct = tracker.below_usual_pct ?? null
  const anyDrop = !!tracker.any_drop
  // Which percentage to switch on: the last one chosen.
  const [choice, setChoice] = useState(pct ?? FIRST_CHOICE)
  const money = (v: number) => formatMoney(v, currency)
  const rules = stats?.alert_rules
  // Until the statistics are read again after a change, they are for another percentage.
  const now = pct !== null && rules?.below_usual_pct === pct ? rules : null
  // Not `disabled` while saving: that would take the keyboard's focus away.
  const change: Props['save'] = c => { if (!busy) save(c) }
  const smallest = rules?.smallest_drop

  return (
    <>
      <div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <input
            id="below-usual"
            type="checkbox"
            checked={pct !== null}
            aria-disabled={busy}
            aria-describedby="below-usual-now"
            onChange={e => change({ below_usual_pct: e.target.checked ? choice : null })}
            className="w-4 h-4 accent-primary"
            aria-label="Below its usual price"
          />
          <select
            value={pct ?? choice}
            aria-disabled={busy}
            onChange={e => {
              const next = Number(e.target.value)
              if (busy) return
              setChoice(next)
              if (pct !== null) save({ below_usual_pct: next })
            }}
            className="bg-bg border border-border rounded-lg px-2 py-1"
            aria-label="How far below its usual price"
          >
            {CHOICES.map(c => <option key={c} value={c}>{c}%</option>)}
          </select>
          <label htmlFor="below-usual">below its usual price</label>
          {rules?.usual_price != null && (
            <span className="text-text-muted">
              Usual {money(rules.usual_price)}{now && now.below_usual_at !== null && <>, so {money(now.below_usual_at)} or less</>}
            </span>
          )}
        </div>
        <div id="below-usual-now" role="status">
          {stats && now && <BelowUsualNow stats={stats} rules={now} money={money} />}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <input
          id="any-drop"
          type="checkbox"
          checked={anyDrop}
          aria-disabled={busy}
          aria-describedby="any-drop-from"
          onChange={e => change({ any_drop: e.target.checked })}
          className="w-4 h-4 accent-primary"
        />
        <label htmlFor="any-drop">Any drop</label>
        {smallest && <span id="any-drop-from" className="text-text-muted">of at least {smallest.pct}% and {money(smallest.amount)}</span>}
      </div>

      {(pct !== null || anyDrop) && (
        <>
          {rules?.sold_out && (
            <p className="text-text-muted">
              {rules.sold_out === 'some'
                ? "Sold-out stores aren't counted for these two, so they can go by another price than the one at the top of this page."
                : "Sold-out stores aren't counted for these two, and no other store has a price now. They wait until one does."}
            </p>
          )}
          <StrengthLimits limits={stats?.strength_limits ?? []} />
        </>
      )}
    </>
  )
}

/** Where the price is now, when that isn't simply above the line. */
function BelowUsualNow({ stats, rules, money }: { stats: TrackerPriceStats; rules: NonNullable<TrackerPriceStats['alert_rules']>; money: (v: number) => string }) {
  const days = stats.windows.w90.points
  const line = rules.below_usual_at === null ? '' : money(rules.below_usual_at)
  const words = {
    waiting: `Not enough prices yet to know what's usual: ${days} ${days === 1 ? 'day' : 'days'} so far. This starts by itself.`,
    told: `It's there now. Before you hear about this again, the price has to go back above ${line}.`,
    passed: "It's there now. You'll hear if it drops further.",
    crossed: "It's there now, and no alert has gone out yet. We try again at each check.",
    above: null,
  }[rules.below_usual_state ?? 'above']
  return words && <p className="text-text-muted mt-1">{words}</p>
}

const LEVEL = { MEDIUM: 'good and strong deals', HIGH: 'strong deals' }

/** Channels set to leave out the weaker alerts will skip many of these. */
function StrengthLimits({ limits }: { limits: NonNullable<TrackerPriceStats['strength_limits']> }) {
  if (limits.length === 0) return null
  return (
    <p className="text-text-muted">
      {limits.map(l => `${channelName(l.channel)} is set to ${LEVEL[l.level]} only.`).join(' ')}{' '}
      A smaller drop may not be sent there. <Link to="/settings" className="text-primary">Change it in Settings</Link>
    </p>
  )
}
