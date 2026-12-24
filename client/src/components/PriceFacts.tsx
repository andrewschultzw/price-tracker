import type { PriceStats } from '../lib/use-price-stats'
import { readingTime } from '../lib/chart-axis'
import { formatMoney } from '../lib/money'
import { LoadFailed } from './LoadFailed'

interface Props extends PriceStats {
  currency: string
  /** The lowest price ever read, and when. */
  allTimeLow: { price: number; at: string } | null
  /** Whether some of its stores' prices aren't counted here. */
  newOnly?: boolean
}

/** Under the chart: the lowest and the usual price, and how today's compares. */
export function PriceFacts({ stats, error, reload, currency, allTimeLow, newOnly = false }: Props) {
  const problem = error && (
    <div className="mt-4">
      <LoadFailed compact what={stats ? 'the latest lowest and usual prices, so these may be out of date' : 'the lowest and usual prices'} reason={error} onRetry={reload} />
    </div>
  )
  if (!stats && !error) return null
  // On an item's first day, or without the statistics, only the lowest is known.
  if (!stats || stats.span_days === 0) {
    return (
      <>
        {problem}
        {allTimeLow && (
          <p className="mt-4 text-sm text-text-muted">
            Lowest {newOnly && 'new price '}so far: <span className="font-semibold text-text">{formatMoney(allTimeLow.price, currency)}</span>,{' '}
            {new Date(readingTime(allTimeLow.at)).toLocaleDateString()}
          </p>
        )}
      </>
    )
  }

  const money = (v: number | null) => (v === null ? '—' : formatMoney(v, currency))
  const compared = stats.days_compared_90d
  const { windows } = stats

  return (
    <>
    {problem}
    <div className="mt-4 text-sm">
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        {([['30 days', windows.w30], ['90 days', windows.w90], ['All time', windows.all]] as const).map(([label, w]) => (
          <div key={label} className="bg-bg rounded-lg p-2 sm:p-3 min-w-0">
            <div className="text-xs text-text-muted mb-1">{label}</div>
            <div className="text-xs text-text-muted">Lowest</div>
            <div className="font-semibold">{money(w.min)}</div>
            {label === 'All time' && allTimeLow && (
              <div className="text-[10px] text-text-muted">{new Date(readingTime(allTimeLow.at)).toLocaleDateString()}</div>
            )}
            <div className="text-xs text-text-muted mt-1">Usual</div>
            <div className="font-semibold">{money(w.median)}</div>
          </div>
        ))}
      </div>
      <p className="text-text-muted mt-3">
        {/* Counting today, as "6 days so far" in the advice does. */}
        {newOnly && 'New prices only. '}Tracked for {stats.span_days + 1} days.
        {compared && compared.days > 1 && <>
          {' '}Of the last {compared.days} days with a price, it cost more than today on {compared.higher}, about the
          same on {compared.same} and less on {compared.lower}.
        </>}
      </p>
    </div>
    </>
  )
}
