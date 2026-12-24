import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import * as api from '../api'
import type { Tracker, TrackerPriceStats } from '../types'
import { PriceContext } from './PriceContext.test-support'

// "X% below its usual price" and "any drop" on the item's page. Made-up data only.
vi.mock('../api')

const LAMP = {
  id: 7, name: 'Made-up lamp', url: 'https://shop.example/lamp', normalized_url: null, threshold_price: null, last_price: 45,
  low_alert_mode: 'all', below_usual_pct: null, any_drop: null,
} as unknown as Tracker
const win = { min: 40, median: 45, max: 60, points: 6 }
type Rules = NonNullable<TrackerPriceStats['alert_rules']>
const stats = (rules: Partial<Rules> = {}, more: Partial<TrackerPriceStats> = {}): TrackerPriceStats => ({
  span_days: 120, windows: { w30: win, w90: win, w365: win, all: win }, suggested_threshold: null, threshold_staleness: null,
  days_compared_90d: null, low_alert_mode: 'all', strength_limits: [],
  alert_rules: {
    smallest_drop: { amount: 0.25, pct: 1 }, usual_price: 45, below_usual_pct: null, below_usual_at: null, below_usual_state: null, sold_out: null, ...rules,
  },
  ...more,
})
const ON: Partial<Rules> = { below_usual_pct: 15, below_usual_at: 38.25, below_usual_state: 'above' }

function Page({ tracker }: { tracker: Tracker }) {
  const [t, setT] = useState(tracker)
  return <MemoryRouter><PriceContext tracker={t} onTrackerUpdated={setT} /></MemoryRouter>
}
const show = (tracker: Partial<Tracker> = {}) => render(<Page tracker={{ ...LAMP, ...tracker }} />)
const belowUsual = () => screen.getByRole('checkbox', { name: 'Below its usual price' })
const howFar = () => screen.getByRole('combobox', { name: 'How far below its usual price' })
const anyDrop = () => screen.getByRole('checkbox', { name: 'Any drop' })

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(api.getTrackerPriceStats).mockResolvedValue(stats())
  vi.mocked(api.updateTracker).mockImplementation(async (_, change) => ({ ...LAMP, ...change }) as Tracker)
})
afterEach(() => { vi.restoreAllMocks() })

describe('the two newer alert rules', () => {
  it('are there and off before the statistics have loaded, and say the numbers once they have', async () => {
    let load!: (s: TrackerPriceStats) => void
    vi.mocked(api.getTrackerPriceStats).mockReturnValue(new Promise(resolve => { load = resolve }))
    show()
    expect(belowUsual()).not.toBeChecked()
    expect(anyDrop()).not.toBeChecked()
    expect(howFar()).toHaveValue('15')
    expect(screen.queryByText(/of at least/)).toBeNull()
    load(stats({ smallest_drop: { amount: 0.4, pct: 2 } }))
    // The server's numbers, not a copy of them.
    expect(await screen.findByText('of at least 2% and $0.40')).toBeInTheDocument()
    expect(screen.getByText('Usual $45.00')).toBeInTheDocument()
  })

  it('15% when first ticked; another percentage; off again', async () => {
    show()
    await screen.findByText('Usual $45.00')
    vi.mocked(api.getTrackerPriceStats).mockResolvedValue(stats(ON))
    fireEvent.click(belowUsual())
    expect(api.updateTracker).toHaveBeenLastCalledWith(7, { below_usual_pct: 15 })
    expect(await screen.findByText('Usual $45.00, so $38.25 or less')).toBeInTheDocument()
    fireEvent.change(howFar(), { target: { value: '20' } })
    expect(api.updateTracker).toHaveBeenLastCalledWith(7, { below_usual_pct: 20 })
    await waitFor(() => expect(howFar()).toHaveValue('20'))
    // The statistics are still those for 15%.
    expect(screen.queryByText(/or less$/, { selector: 'span' })).toBeNull()
    await waitFor(() => expect(belowUsual()).toHaveAttribute('aria-disabled', 'false'))
    fireEvent.click(belowUsual())
    expect(api.updateTracker).toHaveBeenLastCalledWith(7, { below_usual_pct: null })
    await waitFor(() => expect(belowUsual()).not.toBeChecked())
    expect(howFar()).toHaveValue('20')
  })

  it('choosing a percentage while it is off saves nothing until it is switched on', async () => {
    show()
    fireEvent.change(howFar(), { target: { value: '30' } })
    expect(api.updateTracker).not.toHaveBeenCalled()
    fireEvent.click(belowUsual())
    expect(api.updateTracker).toHaveBeenLastCalledWith(7, { below_usual_pct: 30 })
    await waitFor(() => expect(belowUsual()).toBeChecked())
  })

  it("any drop on and off; a save that didn't work says so and changes nothing", async () => {
    show()
    fireEvent.click(anyDrop())
    expect(api.updateTracker).toHaveBeenLastCalledWith(7, { any_drop: true })
    await waitFor(() => expect(anyDrop()).toBeChecked())
    await waitFor(() => expect(anyDrop()).toHaveAttribute('aria-disabled', 'false'))
    vi.mocked(api.updateTracker).mockRejectedValueOnce(new Error('made up'))
    fireEvent.click(anyDrop())
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save.")
    expect(anyDrop()).toBeChecked()
  })

  it('while a save is under way the keyboard stays where it is, and nothing else is sent', async () => {
    vi.mocked(api.updateTracker).mockReturnValue(new Promise(() => {}))
    show()
    anyDrop().focus()
    fireEvent.click(anyDrop())
    await waitFor(() => expect(anyDrop()).toHaveAttribute('aria-disabled', 'true'))
    expect(anyDrop()).toHaveFocus()
    fireEvent.click(anyDrop())
    fireEvent.click(belowUsual())
    expect(api.updateTracker).toHaveBeenCalledTimes(1)
    expect(belowUsual()).not.toBeChecked()
  })

  it('all sold out: says that the two rules wait', async () => {
    vi.mocked(api.getTrackerPriceStats).mockResolvedValue(stats({ sold_out: 'all' }))
    show({ any_drop: 1 })
    expect(await screen.findByText(/no other store has a price now\. They wait until one does\.$/)).toBeInTheDocument()
  })

  it.each<[Rules['below_usual_state'], RegExp | null]>([
    ['waiting', /^Not enough prices yet to know what's usual: 6 days so far\. This starts by itself\.$/],
    ['told', /^It's there now\. Before you hear about this again, the price has to go back above \$38\.25\.$/],
    ['passed', /^It's there now\. You'll hear if it drops further\.$/],
    ['crossed', /^It's there now, and no alert has gone out yet\. We try again at each check\.$/],
    ['above', null],
  ])('says where the price is: %s', async (state, words) => {
    vi.mocked(api.getTrackerPriceStats).mockResolvedValue(stats({ ...ON, below_usual_state: state }))
    show({ below_usual_pct: 15 })
    await screen.findByText(/of at least/)
    if (words) expect(screen.getByText(words)).toBeInTheDocument()
    else expect(screen.queryByText(/It's there now|Not enough prices/)).toBeNull()
  })

  it('sold-out stores and channels for strong deals only are named when they matter, and only with a rule on', async () => {
    vi.mocked(api.getTrackerPriceStats).mockResolvedValue(stats({ sold_out: 'some' }, {
      strength_limits: [{ channel: 'email', level: 'HIGH' }, { channel: 'ntfy', level: 'MEDIUM' }],
    }))
    const { unmount } = show()
    await screen.findByText(/of at least/)
    expect(screen.queryByText(/Sold-out stores/)).toBeNull()
    expect(screen.queryByText(/is set to/)).toBeNull()
    unmount()
    show({ any_drop: 1 })
    expect(await screen.findByText(/^Sold-out stores aren't counted for these two/)).toBeInTheDocument()
    expect(screen.getByText(/^Email is set to strong deals only\. ntfy is set to good and strong deals only\. A smaller drop may not be sent there\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Change it in Settings' })).toHaveAttribute('href', '/settings')
  })
})
