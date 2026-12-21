import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import StatCards from './StatCards'
import type { Tracker } from '../types'
import type { DashboardFilter } from '../lib/dashboard-filter'

const counts = { all: 0, active: 0, 'below-target': 0, errors: 0 } as unknown as Record<DashboardFilter, number>

const tracker = (id: number, url: string, last_price: number, threshold_price: number, normalized_url: string | null = null) =>
  ({ id, name: `Made-up ${id}`, url, normalized_url, last_price, threshold_price, status: 'active' }) as unknown as Tracker

beforeEach(() => {
  // CountUp shows its final value at once under reduced motion.
  window.matchMedia = ((q: string) => ({
    matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {},
  })) as unknown as typeof window.matchMedia
})

describe("StatCards: potential savings in the trackers' currencies", () => {
  it('US trackers: one dollar figure, as before', () => {
    render(<StatCards trackers={[tracker(1, 'https://shop.example/a', 40, 50), tracker(2, 'https://shop.example/b', 5, 7.5)]}
      counts={counts} onSelectFilter={() => {}} />)
    expect(screen.getByText('$12.50')).toBeInTheDocument()
  })

  it('UK trackers (one on a share link): one figure in pounds', () => {
    render(<StatCards trackers={[
      tracker(1, 'https://www.amazon.co.uk/dp/B0MADEUP01', 40, 50),
      tracker(2, 'https://amzn.eu/d/madeUp1', 5, 7.5, 'amazon.co.uk/dp/b0madeup02'),
    ]} counts={counts} onSelectFilter={() => {}} />)
    expect(screen.getByText('£12.50')).toBeInTheDocument()
    expect(screen.queryByText(/\$\d/)).toBeNull()
  })

  it('trackers in several currencies: a figure for each, never added together', () => {
    render(<StatCards trackers={[
      tracker(1, 'https://shop.example/a', 40, 50),
      tracker(2, 'https://www.amazon.de/dp/B0MADEUP01', 5, 7.5),
    ]} counts={counts} onSelectFilter={() => {}} />)
    expect(screen.getByText('$10.00 + €2.50')).toBeInTheDocument()
    expect(screen.queryByText('$12.50')).toBeNull()
  })
})
