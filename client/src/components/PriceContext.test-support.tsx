import { usePriceStats } from '../lib/use-price-stats'
import { currencyFor } from '../lib/money'
import type { Tracker } from '../types'
import { PriceFacts } from './PriceFacts'
import { TargetSettings } from './TargetSettings'

/** For tests: the price facts and the target settings together, fed as the item page feeds them. */
export function PriceContext({ tracker, onTrackerUpdated }: { tracker: Tracker; onTrackerUpdated: (t: Tracker) => void }) {
  const priceStats = usePriceStats(tracker)
  return (
    <>
      <PriceFacts {...priceStats} currency={currencyFor(tracker.normalized_url ?? tracker.url)} allTimeLow={null} />
      <TargetSettings tracker={tracker} stats={priceStats.stats} onTrackerUpdated={onTrackerUpdated} />
    </>
  )
}
