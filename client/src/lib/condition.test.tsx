import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import TrackerCard from '../components/TrackerCard'
import StatCards from '../components/StatCards'
import CategoryCard from '../components/CategoryCard'
import { BasketMembersTable } from '../components/BasketMembersTable'
import { AlertList } from '../components/AlertList'
import type { NotificationHistoryRow } from '../api'
import type { BasketMember, Tracker } from '../types'
import { targetNote } from './advice'
import { searchAlerts } from './alert-history'
import { buildChartData } from './chart-data'
import { CONDITION_CHOICES, CONDITION_LABELS, conditionCounts, noNewPriceReason, priceNow } from './condition'
import { filterCounts, sortTrackers } from './dashboard-filter'
import { isBelowTarget } from './dashboard-sort'

// Everywhere outside the item page that shows or compares a price, for an
// item with a refurbished store. Made-up data only.
const item = (over: Partial<Tracker> = {}) => ({
  id: 1, name: 'Made-up drill', url: 'https://shop.example/drill', normalized_url: null, threshold_price: 100,
  check_interval_minutes: 60, css_selector: null, last_price: 90, last_checked_at: null, last_error: null, consecutive_failures: 0,
  status: 'active', created_at: '', updated_at: '', count_all_conditions: 0, price_condition: 'new', price_gap: null,
  price_gap_reason: null, uncounted: null, ...over,
}) as Tracker
// Its new store has sold out: 90 is the last new price, and 60 is the refurbished one.
const SOLD_OUT = item({
  price_gap: 'no_new_price', price_gap_reason: 'out_of_stock', seller_count: 2, best_seller_url: 'https://shop.example/drill',
  uncounted: { tracker_url_id: 2, url: 'https://outlet.example/drill', condition: 'refurb', price: 60 },
})
const NO_NEW_STORE = item({ ...SOLD_OUT, last_price: null, price_condition: null, price_gap: 'no_new_store', price_gap_reason: null })
const card = (tracker: Tracker) => render(<MemoryRouter><TrackerCard tracker={tracker} sparklineData={[]} minPrice={90} onUpdate={() => {}} onDeleted={() => {}} /></MemoryRouter>)

describe('the choices', () => {
  it('has every condition once, New first, each starting with its short name; all but New say what they mean', () => {
    expect(CONDITION_CHOICES.map(c => c.value).sort()).toEqual(Object.keys(CONDITION_LABELS).sort())
    expect(CONDITION_CHOICES[0].value).toBe('new')
    for (const { value, label } of CONDITION_CHOICES) {
      expect(label.toLowerCase().startsWith(CONDITION_LABELS[value].toLowerCase())).toBe(true)
      if (value !== 'new') expect(label).toMatch(/: \w+/)
    }
  })
})

describe('the rule', () => {
  it('new always counts, and so does a reading with no label; the rest only when switched on', () => {
    for (const c of ['new', null, undefined] as const) expect(conditionCounts({ count_all_conditions: 0 }, c)).toBe(true)
    for (const c of ['refurb', 'open_box', 'warehouse'] as const) {
      expect(conditionCounts({ count_all_conditions: 0 }, c)).toBe(false)
      expect(conditionCounts({ count_all_conditions: null }, c)).toBe(false)
      expect(conditionCounts({ count_all_conditions: 1 }, c)).toBe(true)
    }
  })

  it('a price that cannot be had now is no deal, saving or price to sort by', () => {
    expect(priceNow(item())).toBe(90)
    expect(priceNow(SOLD_OUT)).toBeNull()
    expect([item(), SOLD_OUT, NO_NEW_STORE].map(isBelowTarget)).toEqual([true, false, false])
    expect(filterCounts([item(), SOLD_OUT, NO_NEW_STORE])['below-target']).toBe(1)
    expect(sortTrackers([NO_NEW_STORE, SOLD_OUT, item({ id: 3, last_price: 500 })], 'price')[0].id).toBe(3)
    expect(targetNote(item({ ai_verdict_tier: 'BUY' }))).toBe('Under your $100.00 target.')
    expect(targetNote(item({ ...SOLD_OUT, ai_verdict_tier: 'BUY' }))).toBeNull()
  })

  it('says why, with the last new price only when there was one', () => {
    expect(noNewPriceReason(item())).toBeNull()
    expect(noNewPriceReason(SOLD_OUT)).toBe("It's out of stock new. The last new price was $90.00.")
    expect(noNewPriceReason(item({ price_gap: 'no_new_price', price_gap_reason: 'unavailable', last_price: null })))
      .toBe('No store marked New has given a price yet.')
    expect(noNewPriceReason(item({ price_gap: 'no_new_price', price_gap_reason: 'unavailable' })))
      .toBe("The new price can't be read right now. The last new price was $90.00.")
    expect(noNewPriceReason(NO_NEW_STORE)).toBe('Only prices from stores marked New count.')
  })
})

describe('the dashboard card', () => {
  it('names the condition of a price that is not new', () => {
    card(item({ count_all_conditions: 1, price_condition: 'warehouse' }))
    expect(screen.getByText('$90.00', { selector: '.text-3xl' }).parentElement).toHaveTextContent('$90.00Warehouse')
  })

  it.each([['No new price at the moment', SOLD_OUT], ['No new store on this item', NO_NEW_STORE]])('%s, with the refurbished one labelled', (title, tracker) => {
    const { container } = card(tracker)
    expect(screen.getByText(title)).toBeInTheDocument()
    expect(screen.getByText('Refurbished: $60.00, not counted')).toBeInTheDocument()
    expect(container.querySelector('.text-3xl')).toBeNull()
    expect(container).not.toHaveTextContent('$0')
    expect(container).not.toHaveTextContent('lowest @')
    expect(container).not.toHaveTextContent('at low')
  })

  it('an ordinary item looks as it did', () => {
    const { container } = card(item({ price_condition: undefined, price_gap: undefined, uncounted: undefined }))
    expect(screen.getByText('$90.00', { selector: '.text-3xl' }).parentElement!.textContent).toBe('$90.00')
    expect(container).not.toHaveTextContent('not counted')
  })
})

describe('totals, categories and projects', () => {
  it('no savings or below-target count from a price that cannot be had', () => {
    const trackers = [SOLD_OUT, NO_NEW_STORE]
    const { container } = render(<StatCards trackers={trackers} counts={filterCounts(trackers)} onSelectFilter={vi.fn()} />)
    expect(container).toHaveTextContent('--Potential Savings')
    const category = render(<MemoryRouter><CategoryCard hostname="shop.example" trackers={trackers} /></MemoryRouter>)
    expect(category.container).not.toHaveTextContent('below target')
  })

  it('a project item carries its label, or says there is no new price', () => {
    const member = (over: Partial<BasketMember>) => ({
      tracker_id: 1, tracker_name: 'Drill', last_price: 60, tracker_status: 'active', per_item_ceiling: null, position: 0,
      ai_verdict_tier: null, ai_verdict_reason: null, currency: 'USD', price_condition: 'refurb', price_gap: null, ...over,
    }) as BasketMember
    render(<BasketMembersTable projectId={1} onChange={() => {}} members={[
      member({}), member({ tracker_id: 2, price_condition: null, last_price: null, price_gap: 'no_new_store' }),
      member({ tracker_id: 3, price_condition: 'new', last_price: 90, price_gap: 'no_new_price' }),
    ]} />)
    const rows = screen.getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('$60.00 Refurbished')
    expect(rows[1]).toHaveTextContent(/No new store on this item—/)
    expect(rows[2]).toHaveTextContent('No new price at the moment, so the last one read is used$90.00')
  })
})

describe('alerts and the chart', () => {
  const alert = (id: number, condition: NotificationHistoryRow['condition']) => ({
    id, tracker_id: 1, tracker_url_id: 1, tracker_name: 'Drill', tracker_url: 'https://shop.example/drill', seller_url: null,
    price: 60, threshold_price: 100, alert_type: 'threshold', sent_at: '2026-01-01 00:00:00', channel: 'email', condition,
  }) as NotificationHistoryRow

  it('an alert names the condition and can be found by it', () => {
    const rows = [alert(1, 'refurb'), alert(2, 'new'), alert(3, undefined)]
    render(<MemoryRouter><AlertList alerts={rows} currencyOf={() => 'USD'} showItem /></MemoryRouter>)
    expect(screen.getAllByText('Refurbished')).toHaveLength(1)
    expect(searchAlerts(rows, 'refurbished').map(r => r.id)).toEqual([1])
  })

  it("the chart's legend names a store's condition unless it is new", () => {
    const read = (id: number, seller_url: string, condition: 'new' | 'refurb') =>
      ({ id, tracker_id: 1, seller_url, price: 60, currency: 'USD', condition, scraped_at: `2026-01-0${id} 00:00:00` })
    const { sellers } = buildChartData([read(1, 'https://shop.example/a', 'new'), read(2, 'https://shop.example/b', 'refurb')])
    expect(sellers.map(s => s.label)).toEqual(['shop.example', 'shop.example, Refurbished'])
  })
})
