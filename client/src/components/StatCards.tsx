import { lazy, Suspense, useState, useCallback, useRef } from 'react'
import { Activity, TrendingDown, AlertCircle, DollarSign } from 'lucide-react'
import type { Tracker } from '../types'
import { getTier, pickSaying, type SavingsTier } from '../lib/savings-tiers'
import type { DashboardFilter } from '../lib/dashboard-filter'
import CountUp from './bits/CountUp'
import { priceNow } from '../lib/condition'
import { currencyFor, formatMoney, formatTotals, totalsByCurrency } from '../lib/money'

// SavingsCelebration pulls in canvas-confetti (~4 KB gzipped but bigger
// raw). Lazy load so the Dashboard's initial render doesn't pay the cost
// — the celebration only fires on an explicit user click anyway.
const SavingsCelebration = lazy(() => import('./SavingsCelebration'))

interface Props {
  trackers: Tracker[]
  // Same Record the toolbar chips render their badges from (Dashboard
  // computes it once via filterCounts() and passes it to both). Active /
  // Below Target / Errors MUST read from here rather than recomputing
  // their own predicate — a card and its matching chip disagreeing on the
  // count (e.g. Active counting a status-active-but-errored tracker that
  // the chip excludes) reads as a bug even though each number is
  // individually "correct" for its own private definition.
  counts: Record<DashboardFilter, number>
  onSelectFilter: (f: DashboardFilter) => void
}

export default function StatCards({ trackers, counts, onSelectFilter }: Props) {
  const active = counts.active
  const errors = counts.errors
  const belowThreshold = counts['below-target']
  const trackersWithSavings = trackers.filter(t => {
    const price = priceNow(t)
    return t.threshold_price && price && price < t.threshold_price
  })
  // Each tracker's savings are in its store's currency; pounds and dollars
  // aren't added, so trackers in several currencies show one figure each.
  const savingsTotals = totalsByCurrency(
    trackersWithSavings,
    t => t.threshold_price! - t.last_price!,
    t => currencyFor(t.normalized_url ?? t.url),
  )
  const savingsCurrencies = [...savingsTotals.keys()]
  // The celebration tiers go by the largest single figure, never a sum
  // across currencies.
  const totalSavings = Math.max(0, ...savingsTotals.values())

  // Celebration state for the Potential Savings card. Null = no
  // celebration currently playing. Throttled so spam-clicking can't stack
  // multiple overlapping effects.
  const [celebration, setCelebration] = useState<{ tier: SavingsTier; saying: string; text: string } | null>(null)
  const lastClickRef = useRef(0)

  const handleSavingsClick = useCallback(() => {
    const tier = getTier(totalSavings)
    if (!tier) return
    // Throttle: one celebration every 2 seconds max
    const now = Date.now()
    if (now - lastClickRef.current < 2000) return
    lastClickRef.current = now
    setCelebration({
      tier,
      saying: pickSaying(tier),
      text: formatTotals(savingsTotals),
    })
  }, [totalSavings, savingsTotals])

  const savingsClickable = getTier(totalSavings) !== null

  interface StatCard {
    label: string
    count: number
    icon: typeof Activity
    color: string
    bg: string
    onClick?: () => void
    // Potential Savings renders a dollar CountUp (or the '--' placeholder)
    // instead of the raw count, and doesn't wire onSelectFilter.
    isSavings?: boolean
  }

  const stats: StatCard[] = [
    {
      label: 'Active',
      count: active,
      icon: Activity,
      color: 'text-primary',
      bg: 'bg-primary/10',
      onClick: active > 0 ? () => onSelectFilter('active') : undefined,
    },
    {
      label: 'Below Target',
      count: belowThreshold,
      icon: TrendingDown,
      color: 'text-success',
      bg: 'bg-success/10',
      onClick: belowThreshold > 0 ? () => onSelectFilter('below-target') : undefined,
    },
    {
      label: 'Errors',
      count: errors,
      icon: AlertCircle,
      color: errors > 0 ? 'text-danger' : 'text-text-muted',
      bg: errors > 0 ? 'bg-danger/10' : 'bg-surface-hover',
      onClick: errors > 0 ? () => onSelectFilter('errors') : undefined,
    },
    {
      label: 'Potential Savings',
      count: totalSavings,
      icon: DollarSign,
      color: 'text-warning',
      bg: 'bg-warning/10',
      onClick: savingsClickable ? handleSavingsClick : undefined,
      isSavings: true,
    },
  ]

  return (
    <>
      {/* stat-cards-grid is a hook for the celebration CSS animations
        * (celebration-shake / celebration-bounce target its children). */}
      <div className="stat-cards-grid grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
        {stats.map(s => {
          const clickable = !!s.onClick
          const cardClass = `bg-surface border border-border rounded-xl p-4 flex items-center gap-3 h-full transition-colors ${
            clickable ? 'hover:border-primary/50 hover:bg-surface-hover cursor-pointer' : ''
          }`
          const body = (
            <div className={cardClass}>
              <div className={`${s.bg} ${s.color} rounded-lg p-2.5`}>
                <s.icon className="w-5 h-5" />
              </div>
              <div>
                <div className="text-xl font-bold">
                  {s.isSavings
                    ? (totalSavings <= 0 ? '--'
                      : savingsCurrencies.length === 1
                        ? <CountUp value={totalSavings} format={n => formatMoney(n, savingsCurrencies[0])} />
                        : formatTotals(savingsTotals))
                    : <CountUp value={s.count} />}
                </div>
                <div className="text-xs text-text-muted">{s.label}</div>
              </div>
            </div>
          )
          if (s.onClick) {
            return (
              <button
                key={s.label}
                type="button"
                onClick={s.onClick}
                className="text-left w-full p-0 bg-transparent border-0 block"
                title={s.isSavings ? 'Celebrate your savings' : `View all ${s.label.toLowerCase()} trackers`}
              >
                {body}
              </button>
            )
          }
          return <div key={s.label}>{body}</div>
        })}
      </div>

      {celebration && (
        // No visible fallback — the celebration is conditional and
        // already async from the user's click, so a flash of loading
        // text would be jarring. An empty fragment means the overlay
        // simply appears ~1 frame later if canvas-confetti isn't
        // cached yet.
        <Suspense fallback={null}>
          <SavingsCelebration
            tier={celebration.tier}
            saying={celebration.saying}
            savingsText={celebration.text}
            onDismiss={() => setCelebration(null)}
          />
        </Suspense>
      )}
    </>
  )
}
