import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import * as api from '../api'
import type { NotificationHistoryRow } from '../api'
import type { PriceRecord, Tracker, TrackerPriceStats, TrackerUrl, TrackerUrlCondition } from '../types'
import TrackerDetail from './TrackerDetail'

// The item page when some of its stores aren't new: which price is the
// item's, what isn't counted, and the switch. Made-up data only.
vi.mock('../api')
vi.mock('../components/PriceChart', () => ({ default: () => <div>the chart</div> }))

const NEW_URL = 'https://shop.example/headphones'
const REFURB_URL = 'https://outlet.example/headphones-refurbished'

const ITEM = {
  id: 7, name: 'Made-up headphones', url: NEW_URL, normalized_url: null, threshold_price: 220,
  check_interval_minutes: 360, css_selector: null, last_price: 249, last_checked_at: '2026-01-02 14:00:00', last_error: null,
  consecutive_failures: 0, status: 'active', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00',
  count_all_conditions: 0, price_url: NEW_URL, price_condition: 'new', price_gap: null, price_gap_reason: null,
  uncounted: { tracker_url_id: 2, url: REFURB_URL, condition: 'refurb', price: 216.32 },
} as unknown as Tracker
const store = (id: number, url: string, condition: TrackerUrlCondition, last_price: number | null) => ({
  id, tracker_id: 7, url, position: id - 1, last_price, last_checked_at: null, last_error: null, consecutive_failures: 0,
  status: 'active', condition, created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
}) as TrackerUrl
const STORES = [store(1, NEW_URL, 'new', 249), store(2, REFURB_URL, 'refurb', 216.32)]
const win = { min: 230, median: 260, max: 270, points: 30 }
const STATS: TrackerPriceStats = {
  span_days: 30, windows: { w30: win, w90: win, w365: win, all: win }, suggested_threshold: null,
  threshold_staleness: 'stale_low', days_compared_90d: null, low_alert_mode: 'all',
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(api.getPriceHistory).mockResolvedValue([])
  vi.mocked(api.getTrackerStats).mockResolvedValue({})
  vi.mocked(api.getNotificationHistory).mockResolvedValue([])
  vi.mocked(api.getOverlap).mockResolvedValue(null as never)
  vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 })
  vi.mocked(api.getTrackerPublicSlug).mockResolvedValue(null)
  vi.mocked(api.getTrackerPriceStats).mockResolvedValue(STATS)
})
afterEach(() => { vi.restoreAllMocks() })

function serve(tracker: Partial<Tracker>, stores = STORES) {
  vi.mocked(api.getTracker).mockResolvedValue({ ...ITEM, ...tracker })
  vi.mocked(api.getTrackerUrls).mockResolvedValue(stores)
}
let go: (path: string) => void = () => {}
function Nav() { go = useNavigate(); return null }
async function show(tracker: Partial<Tracker> = {}, stores = STORES) {
  serve(tracker, stores)
  render(
    <MemoryRouter initialEntries={['/tracker/7']}>
      <Nav />
      <Routes><Route path="/tracker/:id" element={<TrackerDetail />} /></Routes>
    </MemoryRouter>,
  )
  expect(screen.queryByRole('switch')).toBeNull() // still loading
  await screen.findByRole('heading', { name: 'Made-up headphones' })
}
const theSwitch = () => screen.getByRole('switch', { name: 'Count refurbished, open-box and warehouse prices for this item' })
const goToStore = () => screen.queryByRole('link', { name: 'Go to store' })
/** The card with the price and the switch. */
const topCard = () => screen.getByRole('heading', { name: 'Made-up headphones' }).closest('.bg-surface') as HTMLElement

describe('an item with a new and a refurbished store', () => {
  it('shows the new price, says the refurbished one is not counted, and has the switch beside it', async () => {
    await show()
    const card = topCard()
    expect(within(card).getByText('$249.00')).toBeInTheDocument()
    expect(card).toHaveTextContent('Refurbished: $216.32 at outlet.example, not counted toward your target')
    expect(theSwitch()).not.toBeChecked()
    expect(goToStore()).toHaveAttribute('href', NEW_URL)
    expect(await screen.findByText(/is below any new price seen in 31 days/)).toBeInTheDocument()
    expect(screen.getByText(/New prices only\. Tracked for 31 days/)).toBeInTheDocument()
  })

  it('leaves the target out when there is none', async () => {
    await show({ threshold_price: null })
    expect(topCard()).toHaveTextContent('Refurbished: $216.32 at outlet.example, not counted')
    expect(topCard()).not.toHaveTextContent('toward your target')
  })

  it('switched on: the refurbished price is the price, with its label, and the statistics are read again', async () => {
    await show()
    await screen.findByText(/New prices only/)
    const reads = vi.mocked(api.getTrackerPriceStats).mock.calls.length
    vi.mocked(api.updateTracker).mockResolvedValue(ITEM)
    serve({ count_all_conditions: 1, last_price: 216.32, price_url: REFURB_URL, price_condition: 'refurb', uncounted: null })
    fireEvent.click(theSwitch())
    await waitFor(() => expect(theSwitch()).toBeChecked())
    expect(api.updateTracker).toHaveBeenCalledWith(7, { count_all_conditions: 1 })
    expect(within(topCard()).getByText('$216.32').textContent).toContain('$216.32Refurbished')
    expect(topCard()).not.toHaveTextContent('not counted')
    expect(goToStore()).toHaveAttribute('href', REFURB_URL)
    expect(vi.mocked(api.getTrackerPriceStats).mock.calls.length).toBeGreaterThan(reads)
    expect(screen.queryByText(/New prices only/)).toBeNull()
    expect(screen.queryByText(/so this was switched on/)).toBeNull()
  })

  it('a change that is not saved says so and leaves the switch as it was', async () => {
    await show()
    vi.mocked(api.updateTracker).mockRejectedValue(new Error('Request failed: 500'))
    fireEvent.click(theSwitch())
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save.")
    expect(theSwitch()).not.toBeChecked()
    expect(theSwitch()).toBeEnabled()
  })

  it('an item sold only new has no switch', async () => {
    await show({ uncounted: null }, [STORES[0]])
    expect(screen.queryByRole('switch')).toBeNull()
    await screen.findByText(/Tracked for 31 days/)
    expect(screen.queryByText(/New prices only/)).toBeNull()
  })
})

describe('beside the tags', () => {
  const LAMP = { id: 8, name: 'Made-up lamp', tags: ['Garden'] }
  const counts = () => screen.getAllByText(/^Count refurbished, open-box and warehouse/).length
  const tagRows = () => screen.getAllByRole('group', { name: 'Tags' }).length
  const settled = () => screen.findByText(/New prices only\. Tracked for 31 days/)

  it('the switch and the tags are there once, however often the page is drawn again', async () => {
    await show({ tags: ['Music'] })
    await settled()
    expect([counts(), tagRows()]).toEqual([1, 1])
    vi.mocked(api.updateTracker).mockResolvedValue(ITEM)
    for (const on of [1, 0, 1]) {
      serve({ tags: ['Music'], count_all_conditions: on })
      fireEvent.click(theSwitch())
      await waitFor(() => expect((theSwitch() as HTMLInputElement).checked).toBe(on === 1))
      await waitFor(() => expect(theSwitch()).toBeEnabled())
      expect([counts(), tagRows()]).toEqual([1, 1])
    }
  })

  it('the next item has its own switch, which saves for that item', async () => {
    await show({ tags: ['Music'], count_all_conditions: 1 })
    await screen.findByText(/Tracked for 31 days/)
    expect(theSwitch()).toBeChecked()
    serve({ ...LAMP, count_all_conditions: 0 })
    go('/tracker/8')
    await screen.findByRole('heading', { name: 'Made-up lamp' })
    await settled()
    expect([counts(), tagRows()]).toEqual([1, 1])
    expect(theSwitch()).not.toBeChecked()
    expect(screen.queryByText('Music')).toBeNull()
    vi.mocked(api.updateTracker).mockResolvedValue(ITEM)
    serve({ ...LAMP, count_all_conditions: 1 })
    fireEvent.click(theSwitch())
    await waitFor(() => expect(theSwitch()).toBeChecked())
    expect(api.updateTracker).toHaveBeenCalledExactlyOnceWith(8, { count_all_conditions: 1 })
  })

  it('a tag being typed stays while the switch is used, and goes with its item', async () => {
    await show({ tags: ['Music'] })
    await settled()
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }))
    fireEvent.change(screen.getByLabelText('New tag'), { target: { value: 'half a t' } })
    vi.mocked(api.updateTracker).mockResolvedValue(ITEM)
    serve({ tags: ['Music'], count_all_conditions: 1 })
    fireEvent.click(theSwitch())
    await waitFor(() => expect(theSwitch()).toBeChecked())
    expect(screen.getByLabelText('New tag')).toHaveValue('half a t')
    serve(LAMP)
    go('/tracker/8')
    await screen.findByRole('heading', { name: 'Made-up lamp' })
    expect(screen.queryByLabelText('New tag')).toBeNull()
  })
})

describe('no new price at the moment', () => {
  it('out of stock new: says so with the last new price, never the refurbished one as the price', async () => {
    await show({ price_gap: 'no_new_price', price_gap_reason: 'out_of_stock' })
    const card = topCard()
    expect(within(card).getByText('No new price at the moment')).toBeInTheDocument()
    expect(card).toHaveTextContent("It's out of stock new. The last new price was $249.00.")
    expect(card).toHaveTextContent('Refurbished: $216.32 at outlet.example, not counted toward your target')
    expect(goToStore()).toHaveAttribute('href', NEW_URL)
  })

  it('never read: no $0 anywhere, and the button goes to the new store', async () => {
    await show({ last_price: null, price_url: null, price_condition: null, price_gap: 'no_new_price', price_gap_reason: 'unavailable' },
      [store(1, REFURB_URL, 'refurb', 216.32), store(2, NEW_URL, 'new', null)])
    expect(topCard()).toHaveTextContent('No store marked New has given a price yet.')
    expect(goToStore()).toHaveAttribute('href', NEW_URL)
    fireEvent.click(screen.getByRole('button', { name: 'I bought this' }))
    expect(screen.getByLabelText('price paid')).toHaveValue(null)
    expect(document.body).not.toHaveTextContent('$0.00 at')
  })

  it('no new store left, switched off: asks, and no button leads to the refurbished store', async () => {
    await show({ last_price: null, price_url: null, price_condition: null, price_gap: 'no_new_store' }, [STORES[1]])
    expect(topCard()).toHaveTextContent('No new store on this itemOnly prices from stores marked New count.')
    expect(topCard()).toHaveTextContent("Should this item's refurbished, open-box or warehouse prices count?")
    expect(theSwitch()).not.toBeChecked()
    expect(goToStore()).toBeNull()
  })
})

describe('relabelling a store', () => {
  const relabel = (row: number, to: TrackerUrlCondition) =>
    fireEvent.change(screen.getAllByTitle('Change condition')[row], { target: { value: to } })

  it('the last new one: the page says the switch was turned on, and shows the price with its label', async () => {
    await show({ uncounted: null }, [STORES[0]])
    vi.mocked(api.updateTrackerUrlCondition).mockResolvedValue(undefined)
    serve({ count_all_conditions: 1, price_condition: 'open_box', uncounted: null }, [store(1, NEW_URL, 'open_box', 249)])
    relabel(0, 'open_box')
    expect(await screen.findByText(/No store here is marked New any more, so this was switched on/)).toBeInTheDocument()
    expect(theSwitch()).toBeChecked()
    expect(topCard()).toHaveTextContent('$249.00Open Box')

    // Switched off by the user, and on again: that is no longer news.
    vi.mocked(api.updateTracker).mockResolvedValue(ITEM)
    fireEvent.click(theSwitch())
    await waitFor(() => expect(screen.queryByText(/so this was switched on/)).toBeNull())
  })

  it('back to New: the switch stays in reach while it is on, and adding a new store ends the message', async () => {
    await show({ uncounted: null }, [STORES[0]])
    vi.mocked(api.updateTrackerUrlCondition).mockResolvedValue(undefined)
    serve({ count_all_conditions: 1, price_condition: 'refurb', uncounted: null }, [store(1, NEW_URL, 'refurb', 249)])
    relabel(0, 'refurb')
    await screen.findByText(/so this was switched on/)
    const both = [store(1, NEW_URL, 'refurb', 249), store(2, REFURB_URL, 'new', 260)]
    vi.mocked(api.addTrackerUrl).mockResolvedValue(both)
    serve({ count_all_conditions: 1, uncounted: null }, both)
    fireEvent.change(screen.getByPlaceholderText('https://www.retailer.com/product/...'), { target: { value: REFURB_URL } })
    fireEvent.click(screen.getByRole('button', { name: 'Add store' }))
    await waitFor(() => expect(screen.queryByText(/so this was switched on/)).toBeNull())

    serve({ count_all_conditions: 1, uncounted: null }, [store(1, NEW_URL, 'new', 249)])
    relabel(0, 'new')
    await waitFor(() => expect(screen.getAllByTitle('Change condition')).toHaveLength(1))
    expect(theSwitch()).toBeChecked()
  })

  it('one of two new ones reads the item again, and says nothing', async () => {
    const both = [STORES[0], store(2, REFURB_URL, 'new', 216.32)]
    await show({ last_price: 216.32, uncounted: null }, both)
    vi.mocked(api.updateTrackerUrlCondition).mockResolvedValue(undefined)
    serve({})
    relabel(1, 'refurb')
    await waitFor(() => expect(topCard()).toHaveTextContent('$249.00'))
    expect(theSwitch()).not.toBeChecked()
    expect(screen.queryByText(/so this was switched on/)).toBeNull()
  })

  it('finishing after another item was opened, it leaves that one alone', async () => {
    await show({ uncounted: null }, [STORES[0]])
    let finish: () => void = () => {}
    vi.mocked(api.updateTrackerUrlCondition).mockReturnValue(new Promise<void>(r => { finish = r }))
    relabel(0, 'refurb')
    serve({ id: 8, name: 'Made-up lamp', count_all_conditions: 1, uncounted: null }, [store(3, REFURB_URL, 'refurb', 20)])
    go('/tracker/8')
    await screen.findByRole('heading', { name: 'Made-up lamp' })
    await screen.findByText(/Tracked for 31 days/)
    const reads = vi.mocked(api.getTrackerPriceStats).mock.calls.length
    finish()
    await waitFor(() => expect(api.updateTrackerUrlCondition).toHaveBeenCalled())
    await new Promise(r => setTimeout(r, 20))
    expect(vi.mocked(api.getTrackerPriceStats).mock.calls.length).toBe(reads)
    expect(screen.queryByText(/so this was switched on/)).toBeNull()
    expect(screen.getByText(/Tracked for 31 days/)).toBeInTheDocument()
  })
})

describe('labels on past prices and alerts', () => {
  it('a refurbished reading and alert carry the label; the savings start from the first price that counts', async () => {
    vi.mocked(api.getPriceHistory).mockResolvedValue([
      { id: 1, tracker_id: 7, tracker_url_id: 2, seller_url: REFURB_URL, price: 210, currency: 'USD', condition: 'refurb', scraped_at: '2026-01-01 00:00:00' },
      { id: 2, tracker_id: 7, tracker_url_id: 1, seller_url: NEW_URL, price: 260, currency: 'USD', condition: 'new', scraped_at: '2026-01-01 01:00:00' },
    ] as PriceRecord[])
    vi.mocked(api.getNotificationHistory).mockResolvedValue([
      { id: 1, tracker_id: 7, tracker_url_id: 2, tracker_name: 'x', tracker_url: NEW_URL, seller_url: REFURB_URL, price: 210,
        threshold_price: 220, alert_type: 'threshold', sent_at: '2026-01-01 00:00:00', channel: 'email', condition: 'refurb' },
    ] as NotificationHistoryRow[])
    await show()
    expect((await screen.findByRole('cell', { name: /\$210\.00/ })).textContent).toBe('$210.00Refurbished')
    expect(screen.getByRole('cell', { name: /\$260\.00/ }).textContent).toBe('$260.00')
    const alerts = screen.getByRole('heading', { name: 'Past alerts' }).parentElement!
    expect(alerts).toHaveTextContent('Price $210.00Refurbished')
    fireEvent.click(screen.getByRole('button', { name: 'I bought this' }))
    expect(screen.getByText(/Estimated savings/)).toHaveTextContent('$11.00') // 260 - 249, not 210
    expect(screen.getByRole('option', { name: 'outlet.example, Refurbished' })).toBeInTheDocument()
  })
})
