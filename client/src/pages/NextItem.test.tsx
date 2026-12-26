import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import * as api from '../api'
import type { Tracker, TrackerUrl } from '../types'
import TrackerDetail from './TrackerDetail'

// Going from one item's page straight to another's: nothing typed, opened or
// still under way at the first may turn up at the second. Made-up data only.
vi.mock('../api')
vi.mock('../components/PriceChart', () => ({ default: () => <div>the chart</div> }))

const LAMP = {
  id: 7, name: 'Made-up lamp', url: 'https://lamp.example/lamp', normalized_url: null, threshold_price: 50,
  check_interval_minutes: 360, css_selector: null, last_price: 60, last_checked_at: '2026-01-02 14:00:00', last_error: null,
  consecutive_failures: 0, status: 'active', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00',
} as unknown as Tracker
const FAN = { ...LAMP, id: 8, name: 'Made-up fan', url: 'https://fan.example/fan', last_price: 80, threshold_price: 70 } as Tracker
const store = (id: number, tracker_id: number, url: string, position = 0) => ({
  id, tracker_id, url, position, last_price: 60, last_checked_at: null, last_error: null, consecutive_failures: 0,
  status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
}) as TrackerUrl
const LAMP_STORES = [store(1, 7, 'https://lamp.example/lamp'), store(2, 7, 'https://second.example/lamp', 1)]
const FAN_STORES = [store(9, 8, 'https://fan.example/fan')]
const LINK = 'https://third.example/lamp'

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  vi.mocked(api.getTracker).mockImplementation(async id => (id === 8 ? FAN : LAMP))
  vi.mocked(api.getTrackerUrls).mockImplementation(async id => (id === 8 ? FAN_STORES : LAMP_STORES))
  vi.mocked(api.getPriceHistory).mockResolvedValue([])
  vi.mocked(api.getTrackerStats).mockResolvedValue({})
  vi.mocked(api.getNotificationHistory).mockResolvedValue([])
  vi.mocked(api.getOverlap).mockResolvedValue(null as never)
  vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 })
  vi.mocked(api.getTrackerPublicSlug).mockResolvedValue(null)
  vi.mocked(api.getTrackerPriceStats).mockReturnValue(new Promise(() => {}))
  vi.mocked(api.getSettings).mockResolvedValue({ alert_card_answered: 'true' })
})
afterEach(() => { vi.restoreAllMocks() })

let go: (path: string) => void = () => {}
function Nav() { go = useNavigate(); return null }
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
async function openLamp() {
  render(
    <MemoryRouter initialEntries={['/tracker/7']}>
      <Nav />
      <Routes>
        <Route path="/tracker/:id" element={<TrackerDetail />} />
        <Route path="/" element={<div>dashboard</div>} />
      </Routes>
    </MemoryRouter>,
  )
  await screen.findByRole('heading', { name: 'Made-up lamp' })
}
async function openFan() {
  act(() => go('/tracker/8'))
  await screen.findByRole('heading', { name: 'Made-up fan' })
  await settle()
}
const storeLink = () => screen.getByLabelText("Link to another store's page")
const storeCondition = () => screen.getByTitle('Condition at the new store')
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const stores = () => screen.getAllByRole('button', { name: /^Change the link to/ }).map(b => b.getAttribute('aria-label'))
const typeStore = (link: string) => fireEvent.change(storeLink(), { target: { value: link } })

/** The fan's page as it was opened: its own item and stores, no error. */
function onlyTheFan() {
  expect(screen.getByRole('heading', { name: 'Made-up fan' })).toBeInTheDocument()
  expect(stores()).toEqual(['Change the link to fan.example'])
  expect(screen.queryByText(/made-up failure/)).toBeNull()
  expect(screen.queryByText('dashboard')).toBeNull()
}

describe('what was typed or open at the first item', () => {
  it('a half-typed store link and its condition are gone', async () => {
    await openLamp()
    typeStore(LINK)
    fireEvent.change(storeCondition(), { target: { value: 'refurb' } })
    await openFan()
    expect(storeLink()).toHaveValue('')
    expect(storeCondition()).toHaveValue('new')
  })

  it('so is the reason a store could not be added', async () => {
    await openLamp()
    vi.mocked(api.addTrackerUrl).mockRejectedValue(new Error('made-up failure'))
    typeStore(LINK)
    press('Add store')
    expect(await screen.findByText(/made-up failure/)).toBeInTheDocument()
    await openFan()
    onlyTheFan()
  })

  it('an open "I bought this" window is closed', async () => {
    await openLamp()
    press('I bought this')
    expect(screen.getByRole('heading', { name: 'Log Purchase' })).toBeInTheDocument()
    await openFan()
    expect(screen.queryByRole('heading', { name: 'Log Purchase' })).toBeNull()
  })

  it('the name being edited, the target and the Doorbuster times are the second item\'s own', async () => {
    await openLamp()
    press('Edit')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Half a name' } })
    fireEvent.change(screen.getByLabelText('Target price, or less'), { target: { value: '12' } })
    fireEvent.change(screen.getByLabelText('Check every (minutes)'), { target: { value: '5' } })
    await openFan()
    expect(screen.queryByLabelText('Name')).toBeNull()
    expect(screen.getByLabelText('Target price, or less')).toHaveValue(70)
    expect(screen.getByLabelText('Check every (minutes)')).toHaveValue(null)
  })
})

describe('an answer for the first item that comes at the second', () => {
  /** Something asked for at the lamp, still unanswered. */
  function held<T>() {
    let answer!: (v: T) => void
    let fail!: (e: Error) => void
    const promise = new Promise<T>((yes, no) => { answer = yes; fail = no })
    return { promise, answer, fail }
  }
  type Held = ReturnType<typeof held<never>>
  const CASES: [string, unknown, (h: Held) => void][] = [
    ['adding a store', [...LAMP_STORES, store(3, 7, LINK, 2)], h => {
      vi.mocked(api.addTrackerUrl).mockReturnValue(h.promise)
      typeStore(LINK)
      press('Add store')
    }],
    ['removing a store', [LAMP_STORES[0]], h => {
      vi.mocked(api.deleteTrackerUrl).mockReturnValue(h.promise)
      fireEvent.click(screen.getAllByTitle('Remove store')[1])
    }],
    ["changing a store's condition", {}, h => {
      vi.mocked(api.updateTrackerUrlCondition).mockReturnValue(h.promise)
      fireEvent.change(screen.getAllByTitle('Change condition')[0], { target: { value: 'refurb' } })
    }],
    ['saving the target', { ...LAMP, threshold_price: 12 }, h => {
      vi.mocked(api.updateTracker).mockReturnValue(h.promise)
      fireEvent.change(screen.getByLabelText('Target price, or less'), { target: { value: '12' } })
      press('Save target')
    }],
    ['an alert choice', { ...LAMP, low_alert_mode: 'off' }, h => {
      vi.mocked(api.updateTracker).mockReturnValue(h.promise)
      fireEvent.change(screen.getByLabelText('Record lows'), { target: { value: 'off' } })
    }],
    ['saving the name', LAMP, h => {
      vi.mocked(api.updateTracker).mockReturnValue(h.promise)
      press('Edit')
      press('Save')
    }],
    ['the wishlist', {}, h => {
      vi.mocked(api.setTrackerWishlist).mockReturnValue(h.promise)
      press('+ Add to wishlist')
    }],
    ['a purchase', { purchase: { id: 1, tracker_id: 7 }, tracker: { ...LAMP, status: 'purchased' } }, h => {
      vi.mocked(api.createPurchase).mockReturnValue(h.promise)
      press('I bought this')
      press('Confirm Purchase')
    }],
    ['a check', { ...LAMP, store_checks: { 1: 'read' } }, h => {
      vi.mocked(api.checkTracker).mockReturnValue(h.promise)
      press('Check now')
    }],
    ['pausing', {}, h => {
      vi.mocked(api.updateTracker).mockReturnValue(h.promise)
      press('Pause')
    }],
    ['deleting', undefined, h => {
      vi.mocked(api.deleteTracker).mockReturnValue(h.promise)
      press('Delete')
    }],
  ]

  /** Every read of the server so far, whichever item it was for. */
  const reads = () => [
    api.getTracker, api.getTrackerUrls, api.getPriceHistory, api.getTrackerStats, api.getNotificationHistory,
    api.getOverlap, api.listPurchases, api.getTrackerPublicSlug, api.getTrackerPriceStats, api.getSettings,
  ].reduce((n, f) => n + vi.mocked(f).mock.calls.length, 0)

  for (const [what, answer, start] of CASES) {
    for (const how of ['the answer', 'a failure']) {
      it(`${what}: ${how} doesn't show, and nothing is read for it`, async () => {
        const h = held<never>()
        await openLamp()
        start(h)
        await openFan()
        // Half typed at the fan, and staying so.
        typeStore('https://half.example/')
        const before = reads()
        // A read made now stays unanswered, so whatever the late answer changed stays to be seen.
        vi.mocked(api.getTracker).mockReturnValue(new Promise(() => {}))
        vi.mocked(api.getTrackerUrls).mockReturnValue(new Promise(() => {}))
        await act(async () => { if (how === 'a failure') h.fail(new Error('made-up failure')); else h.answer(answer as never) })
        await settle()
        onlyTheFan()
        expect(storeLink()).toHaveValue('https://half.example/')
        expect(screen.getByRole('button', { name: 'Add store' })).toBeEnabled()
        expect(reads()).toBe(before)
      })
    }
  }

  for (const [what, , start] of CASES.slice(0, 3)) {
    it(`${what}: a failure that no page shows is in the log`, async () => {
      const h = held<never>()
      await openLamp()
      start(h)
      await openFan()
      await act(async () => h.fail(new Error('made-up failure')))
      expect(console.error).toHaveBeenCalledWith('tracker detail: change failed',
        expect.objectContaining({ trackerId: 7, error: expect.stringContaining('made-up failure') }))
    })
  }

  it('a late save of the first name leaves the second in its form', async () => {
    const h = held<Tracker>()
    await openLamp()
    vi.mocked(api.updateTracker).mockReturnValue(h.promise)
    press('Edit')
    press('Save')
    await openFan()
    press('Edit')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Half a fan' } })
    await act(async () => h.answer(LAMP))
    await settle()
    expect(screen.getByLabelText('Name')).toHaveValue('Half a fan')
  })

  it("the link to the first item's public page never shows", async () => {
    const h = held<string | null>()
    vi.mocked(api.getTrackerPublicSlug).mockImplementation(id => (id === 7 ? h.promise : Promise.resolve(null)))
    await openLamp()
    await openFan()
    await act(async () => h.answer('made-up-lamp'))
    await settle()
    expect(screen.queryByRole('link', { name: /View public page/ })).toBeNull()
  })
})

describe('opening a second item', () => {
  it('reads each thing once for it, and the settings not again', async () => {
    await openLamp()
    await settle()
    const each = {
      getTracker: api.getTracker, getTrackerUrls: api.getTrackerUrls, getPriceHistory: api.getPriceHistory,
      getTrackerStats: api.getTrackerStats, getNotificationHistory: api.getNotificationHistory, getOverlap: api.getOverlap,
      listPurchases: api.listPurchases, getTrackerPublicSlug: api.getTrackerPublicSlug,
      getTrackerPriceStats: api.getTrackerPriceStats, getSettings: api.getSettings, getAlertChoices: api.getAlertChoices,
    }
    const count = () => Object.fromEntries(Object.entries(each).map(([name, f]) => [name, vi.mocked(f).mock.calls.length]))
    const first = count()
    await openFan()
    const both = count()
    expect(Object.fromEntries(Object.keys(each).map(name => [name, both[name] - first[name]]))).toEqual({
      getTracker: 1, getTrackerUrls: 1, getPriceHistory: 1, getTrackerStats: 1, getNotificationHistory: 1, getOverlap: 1,
      listPurchases: 1, getTrackerPublicSlug: 1, getTrackerPriceStats: 1, getSettings: 0, getAlertChoices: 0,
    })
  })

  it('loads with the effects run twice too, as in development', async () => {
    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/tracker/7']}>
          <Routes><Route path="/tracker/:id" element={<TrackerDetail />} /></Routes>
        </MemoryRouter>
      </StrictMode>,
    )
    expect(await screen.findByRole('heading', { name: 'Made-up lamp' })).toBeInTheDocument()
  })

  it("keeps the chart's range", async () => {
    await openLamp()
    press('90d')
    await openFan()
    expect(screen.getByRole('button', { name: '90d' })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(api.getPriceHistory).toHaveBeenLastCalledWith(8, '90d'))
    expect(vi.mocked(api.getPriceHistory).mock.calls.filter(([id]) => id === 8)).toHaveLength(1)
  })
})
