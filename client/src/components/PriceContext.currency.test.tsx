import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import * as api from '../api'
import { PriceContext } from './PriceContext.test-support'
import type { Tracker, TrackerPriceStats } from '../types'

const win = (min: number, median: number) => ({ min, median, max: median + 10, samples: 5 })
const STATS = {
  span_days: 120,
  windows: { w30: win(40, 45), w90: win(38, 44), w365: win(35, 43), all: win(35, 43) },
  suggested_threshold: 39,
  threshold_staleness: null,
  days_compared_90d: { days: 90, higher: 60, same: 20, lower: 10 },
  low_alert_mode: 'all',
} as unknown as TrackerPriceStats

const tracker = (url: string) => ({ id: 7, url, last_price: 44, threshold_price: 60 }) as unknown as Tracker

beforeEach(() => {
  vi.restoreAllMocks()
})

describe("the item page's price facts and target: prices in the tracker's store's currency", () => {
  it('a regional tracker: the windows and the suggested target in its currency', async () => {
    vi.spyOn(api, 'getTrackerPriceStats').mockResolvedValue(STATS)
    render(<PriceContext tracker={tracker('https://www.amazon.de/dp/B0MADEUP01')} onTrackerUpdated={() => {}} />)
    expect(await screen.findByText('€40.00')).toBeInTheDocument()
    expect(screen.getByText('€39.00')).toBeInTheDocument()
    expect(screen.queryByText(/\$\d/)).toBeNull()
  })

  it("a share link's key decides: amzn.eu keyed to amazon.de is in euros", async () => {
    vi.spyOn(api, 'getTrackerPriceStats').mockResolvedValue(STATS)
    const t = { ...tracker('https://amzn.eu/d/madeUp1'), normalized_url: 'amazon.de/dp/b0madeup01' } as Tracker
    render(<PriceContext tracker={t} onTrackerUpdated={() => {}} />)
    expect(await screen.findByText('€40.00')).toBeInTheDocument()
  })

  it('a US tracker keeps "$"', async () => {
    vi.spyOn(api, 'getTrackerPriceStats').mockResolvedValue(STATS)
    render(<PriceContext tracker={tracker('https://shop.example/products/widget')} onTrackerUpdated={() => {}} />)
    expect(await screen.findByText('$40.00')).toBeInTheDocument()
    expect(screen.getByText('$39.00')).toBeInTheDocument()
  })
})
