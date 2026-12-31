import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import * as api from '../api'
import { adviceLabel, targetNote } from '../lib/advice'
import { compositeLabel } from '../lib/basket'
import type { BasketMember, Project, Tracker, TrackerPriceStats } from '../types'
import { AIInsightsCard } from './AIInsightsCard'
import { BasketMembersTable } from './BasketMembersTable'
import { PriceContext } from './PriceContext.test-support'
import TrackerCard from './TrackerCard'

const tracker = (overrides: Partial<Tracker> = {}) => ({
  id: 7, name: 'Made-up kettle', url: 'https://shop.example/kettle', normalized_url: null, status: 'active',
  last_price: 59, threshold_price: null, last_checked_at: null, last_error: null, consecutive_failures: 0,
  ai_verdict_tier: 'HOLD', ai_verdict_reason_key: 'at_usual', ai_verdict_reason: 'At its usual $59.00.',
  ...overrides,
}) as Tracker

const card = (t: Tracker) => render(
  <MemoryRouter><TrackerCard tracker={t} sparklineData={[]} onUpdate={() => {}} onDeleted={() => {}} /></MemoryRouter>,
)

beforeEach(() => { vi.restoreAllMocks() })

describe('adviceLabel', () => {
  it.each([
    ['BUY', 'below_usual', 'Good price'],
    ['WAIT', 'above_usual', 'High price'],
    ['HOLD', 'at_usual', 'Usual price'],
    ['HOLD', 'gathering_data', 'Not enough history yet'],
  ] as const)('%s with %s reads "%s"', (tier, key, words) => {
    expect(adviceLabel(tier, key)).toBe(words)
  })
})

describe('targetNote', () => {
  it('says when the price is at or under the target, in its currency', () => {
    expect(targetNote(tracker({ threshold_price: 60 }))).toBe('Under your $60.00 target.')
    expect(targetNote(tracker({ threshold_price: 59 }))).toBe('At your $59.00 target.')
    expect(targetNote(tracker({ threshold_price: 60, url: 'https://www.amazon.co.uk/dp/B0MADEUP01' }))).toBe('Under your £60.00 target.')
  })

  it('nothing above the target, with no target, or with no advice', () => {
    expect(targetNote(tracker({ threshold_price: 58 }))).toBeNull()
    expect(targetNote(tracker())).toBeNull()
    expect(targetNote(tracker({ threshold_price: 60, ai_verdict_tier: null }))).toBeNull()
    expect(targetNote(tracker({ threshold_price: 60, last_price: null }))).toBeNull()
  })
})

describe('the advice on a card and on the item page', () => {
  it.each([['card', card], ['item page', (t: Tracker) => render(<AIInsightsCard tracker={t} />)]])(
    '%s: label, reason and target as text, not in a tooltip', (_where, show) => {
      show(tracker({ threshold_price: 60 }))
      expect(screen.getByText('Usual price')).not.toHaveAttribute('title')
      expect(screen.getByText(/At its usual \$59\.00\./)).toHaveTextContent('At its usual $59.00. Under your $60.00 target.')
      expect(screen.queryByText(/\b(BUY|WAIT|HOLD)\b/)).toBeNull()
    })

  it.each([['card', card], ['item page', (t: Tracker) => render(<AIInsightsCard tracker={t} />)]])(
    '%s: nothing when the server gives no advice', (_where, show) => {
      show(tracker({ threshold_price: 60, ai_verdict_tier: null, ai_verdict_reason: null, ai_verdict_reason_key: null }))
      expect(screen.queryByText(/price$|usual|your \$60/i)).toBeNull()
    })
})

describe('the "at low" chip', () => {
  const atLow = (tier: Tracker['ai_verdict_tier']) => render(
    <MemoryRouter><TrackerCard tracker={tracker({ ai_verdict_tier: tier })} minPrice={59} sparklineData={[]} onUpdate={() => {}} onDeleted={() => {}} /></MemoryRouter>,
  )

  it('shows at a good price', () => {
    atLow('BUY')
    expect(screen.getByText('at low')).toBeInTheDocument()
  })

  it.each(['HOLD', null] as const)('never beside a usual price or no advice (%s)', tier => {
    atLow(tier)
    expect(screen.queryByText('at low')).toBeNull()
  })
})

describe('projects', () => {
  const project = { id: 1, user_id: 1, name: 'Made-up kitchen', target_total: 100, status: 'active', created_at: '', updated_at: '' } as Project
  const member = (price: number | null, tier: BasketMember['ai_verdict_tier'] = null): BasketMember => ({
    tracker_id: 1, tracker_name: 'Made-up kettle', last_price: price, tracker_status: 'active', per_item_ceiling: null, position: 0,
    ai_verdict_tier: tier, ai_verdict_reason: tier && 'A made-up reason.', ai_verdict_reason_key: 'at_usual',
  })

  it('the pill speaks of the total, not of good prices', () => {
    expect(compositeLabel(project, [member(90, 'HOLD')])).toBe('On target')
    expect(compositeLabel(project, [member(90, 'WAIT')])).toBe('On target, with a high price')
    expect(compositeLabel(project, [member(110, 'BUY')])).toBe('Over target')
    expect(compositeLabel(project, [member(null)])).toBe('No total')
  })

  it("each item shows its own label and reason", () => {
    render(<BasketMembersTable projectId={1} members={[member(90, 'BUY')]} onChange={() => {}} />)
    expect(screen.getByText('Good price')).toBeInTheDocument()
    expect(screen.getByText('A made-up reason.')).toBeInTheDocument()
  })
})

describe('the price facts and the target', () => {
  const win = { min: 45, median: 45, max: 45, points: 90 }
  const stats = (overrides: Partial<TrackerPriceStats>): TrackerPriceStats => ({
    span_days: 120, windows: { w30: win, w90: win, w365: win, all: win }, suggested_threshold: null,
    threshold_staleness: null, days_compared_90d: { days: 90, higher: 0, same: 90, lower: 0 }, low_alert_mode: 'all',
    ...overrides,
  })
  const show = async (s: Partial<TrackerPriceStats>) => {
    vi.spyOn(api, 'getTrackerPriceStats').mockResolvedValue(stats(s))
    render(<PriceContext tracker={tracker()} onTrackerUpdated={() => {}} />)
    await screen.findByText(/^Tracked for/)
  }

  it('a flat price: every day the same, never "cheaper than", and no suggested target', async () => {
    await show({})
    expect(screen.getByText(/Of the last 90 days/)).toHaveTextContent(
      'Of the last 90 days with a price, it cost more than today on 0, about the same on 90 and less on 0.',
    )
    expect(screen.queryByText(/cheaper than/)).toBeNull()
    expect(screen.queryByText(/Suggested target/)).toBeNull()
  })

  it('counts today, so it agrees with "6 days so far" beside it', async () => {
    await show({ span_days: 5, days_compared_90d: { days: 6, higher: 0, same: 2, lower: 4 } })
    expect(screen.getByText(/^Tracked for 6 days\./)).toBeInTheDocument()
  })

  it('no comparison when there is no advice', async () => {
    await show({ days_compared_90d: null })
    expect(screen.queryByText(/Of the last/)).toBeNull()
  })
})
