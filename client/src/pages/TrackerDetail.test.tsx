import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import * as api from '../api'
import TrackerDetail from './TrackerDetail'
import type { PriceRecord, Tracker, TrackerUrl } from '../types'

vi.mock('../api')

// Made-up tracker only: this repo is public.
const TRACKER = {
  id: 7,
  name: 'Acme Log Splitter',
  url: 'https://shop.example/products/acme',
  normalized_url: null,
  threshold_price: 1000,
  check_interval_minutes: 360,
  css_selector: null,
  last_price: 1299.99,
  last_checked_at: '2026-01-02 14:00:00',
  last_error: null,
  consecutive_failures: 0,
  status: 'active',
  created_at: '2026-01-01 00:00:00',
  updated_at: '2026-01-02 14:00:00',
} as unknown as Tracker

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.mocked(api.getTracker).mockResolvedValue(TRACKER)
  vi.mocked(api.getPriceHistory).mockResolvedValue([])
  vi.mocked(api.getTrackerStats).mockResolvedValue({})
  vi.mocked(api.getNotificationHistory).mockResolvedValue([])
  vi.mocked(api.getTrackerUrls).mockResolvedValue([])
  vi.mocked(api.getOverlap).mockResolvedValue(null as never)
  vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 })
  vi.mocked(api.getTrackerPublicSlug).mockResolvedValue(null)
  // The context card: renders nothing until its stats arrive.
  vi.mocked(api.getTrackerPriceStats).mockReturnValue(new Promise(() => {}))
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/tracker/7']}>
      <Routes>
        <Route path="/tracker/:id" element={<TrackerDetail />} />
        <Route path="/" element={<div>dashboard</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('TrackerDetail: Check Now', () => {
  it('says so when the check request fails, and clears it on a retry that works', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderPage()
    const button = await screen.findByRole('button', { name: /check now/i })

    vi.mocked(api.checkTracker).mockRejectedValueOnce(new Error('Request failed: 500'))
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check this item. Try again.")
    expect(screen.getByRole('button', { name: /check now/i })).not.toBeDisabled()
    // The raw error stays out of the page.
    expect(screen.queryByText(/Request failed/)).toBeNull()

    vi.mocked(api.checkTracker).mockResolvedValueOnce({ ...TRACKER, store_checks: {} })
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(api.checkTracker).toHaveBeenCalledTimes(2)
  })

  it('reloads the tracker after a check that works, with no alert', async () => {
    renderPage()
    const button = await screen.findByRole('button', { name: /check now/i })
    const loadsBefore = vi.mocked(api.getTracker).mock.calls.length
    vi.mocked(api.checkTracker).mockResolvedValueOnce({ ...TRACKER, store_checks: {} })
    fireEvent.click(button)
    await waitFor(() => expect(vi.mocked(api.getTracker).mock.calls.length).toBeGreaterThan(loadsBefore))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('TrackerDetail: an item another app added', () => {
  it('says which key added it; an own item says nothing', async () => {
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, added_by: 'Shopping list' })
    const { unmount } = renderPage()
    expect(await screen.findByText('Added by Shopping list')).toBeInTheDocument()
    unmount()
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, added_by: null })
    renderPage()
    expect(await screen.findByText(/^Checked /)).toBeInTheDocument()
    expect(screen.queryByText(/added by/i)).toBeNull()
  })
})

describe('TrackerDetail: tags', () => {
  it('has them, and nothing about them when the server sends none', async () => {
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, tags: ['Garden'] })
    const { unmount } = renderPage()
    expect(await screen.findByRole('group', { name: 'Tags' })).toHaveTextContent('Garden')
    unmount()
    vi.mocked(api.getTracker).mockResolvedValue(TRACKER)
    renderPage()
    await screen.findByRole('button', { name: /check now/i })
    expect(screen.queryByRole('group', { name: 'Tags' })).toBeNull()
  })

  it('one added while the page reloads stays, though the reload began before it', async () => {
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, tags: [] })
    renderPage()
    const button = await screen.findByRole('button', { name: /check now/i })
    let finish: (t: Tracker) => void = () => {}
    vi.mocked(api.getTracker).mockReturnValueOnce(new Promise(r => { finish = r }))
    const loads = vi.mocked(api.getTracker).mock.calls.length
    vi.mocked(api.checkTracker).mockResolvedValueOnce({ ...TRACKER, store_checks: {} })
    fireEvent.click(button)
    await waitFor(() => expect(vi.mocked(api.getTracker).mock.calls.length).toBeGreaterThan(loads))

    vi.mocked(api.addTag).mockResolvedValueOnce({ tags: ['Garden'] })
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }))
    fireEvent.change(screen.getByLabelText('New tag'), { target: { value: 'Garden' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByRole('button', { name: 'Remove tag Garden' })).toBeInTheDocument()

    finish({ ...TRACKER, name: 'Acme Log Splitter, new name', tags: [] })
    expect(await screen.findByText('Acme Log Splitter, new name')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove tag Garden' })).toBeInTheDocument()
  })
})

describe("TrackerDetail: another item's tags, and later loads", () => {
  const shown = () => screen.queryAllByRole('button', { name: /^Remove tag/ }).map(b => b.getAttribute('aria-label'))
  const item = (id: number, tags: string[]) => ({ ...TRACKER, id, name: `Item ${id}`, tags })
  const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
  /** Item 7 open, with a tag being added to it; its answer comes when called. */
  async function adding() {
    vi.mocked(api.getTracker).mockResolvedValueOnce(item(7, ['Old']))
    render(
      <MemoryRouter initialEntries={['/tracker/7']}>
        <Link to="/tracker/8">to eight</Link>
        <Routes><Route path="/tracker/:id" element={<TrackerDetail />} /></Routes>
      </MemoryRouter>,
    )
    let answer: (r: { tags: string[] }) => void = () => {}
    vi.mocked(api.addTag).mockReturnValueOnce(new Promise(r => { answer = r }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add tag' }))
    fireEvent.change(screen.getByLabelText('New tag'), { target: { value: 'Garden' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    return () => act(async () => answer({ tags: ['Garden', 'Old'] }))
  }

  it('an answer that comes while the next item loads stays off that item', async () => {
    const answer = await adding()
    let eight: (t: Tracker) => void = () => {}
    vi.mocked(api.getTracker).mockReturnValueOnce(new Promise(r => { eight = r }))
    fireEvent.click(screen.getByText('to eight'))
    await flush()
    await answer()
    await act(async () => eight(item(8, ['Eight'])))
    await waitFor(() => expect(shown()).toEqual(['Remove tag Eight']))
  })

  it('and so does one that comes once the next item is open', async () => {
    const answer = await adding()
    vi.mocked(api.getTracker).mockResolvedValueOnce(item(8, ['Eight']))
    fireEvent.click(screen.getByText('to eight'))
    await waitFor(() => expect(shown()).toEqual(['Remove tag Eight']))
    await answer()
    expect(shown()).toEqual(['Remove tag Eight'])
  })

  it('a load that begins after a change brings what was changed elsewhere', async () => {
    await (await adding())()
    expect(shown()).toEqual(['Remove tag Garden', 'Remove tag Old'])
    vi.mocked(api.getTracker).mockResolvedValue(item(7, ['From another tab']))
    vi.mocked(api.checkTracker).mockResolvedValueOnce({ ...TRACKER, store_checks: {} })
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    await waitFor(() => expect(shown()).toEqual(['Remove tag From another tab']))
  })

  it('recording a purchase keeps them, though its answer has none', async () => {
    await (await adding())()
    vi.mocked(api.getTracker).mockReturnValue(new Promise(() => {}))
    vi.mocked(api.createPurchase).mockResolvedValueOnce({
      purchase: { id: 1, tracker_id: 7, price: 40, quantity: 1, purchased_at: '2026-01-02' }, tracker: { ...TRACKER, name: 'Item 7, bought', status: 'purchased' },
    } as never)
    fireEvent.click(screen.getByRole('button', { name: 'I bought this' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Purchase' }))
    expect(await screen.findByRole('heading', { name: 'Item 7, bought' })).toBeInTheDocument()
    expect(shown()).toEqual(['Remove tag Garden', 'Remove tag Old'])
  })
})

describe('TrackerDetail: price history download', () => {
  it('shows the buttons only once the tracker has loaded', async () => {
    let finish: (t: Tracker) => void = () => {}
    vi.mocked(api.getTracker).mockReturnValueOnce(new Promise(r => { finish = r }))
    renderPage()
    expect(screen.queryByRole('button', { name: 'CSV' })).toBeNull()
    finish(TRACKER)
    expect(await screen.findByRole('button', { name: 'CSV' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'JSON' })).toBeEnabled()
    // No plain links left that would save a 401 on an expired session.
    expect(document.querySelector('a[href*="/export"]')).toBeNull()
  })

  it('downloads through the API helper, and disables both buttons while it runs', async () => {
    let finish: () => void = () => {}
    vi.mocked(api.downloadPriceHistory).mockReturnValueOnce(new Promise<void>(r => { finish = r }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'JSON' }))
    expect(api.downloadPriceHistory).toHaveBeenCalledWith(7, 'json')
    await waitFor(() => expect(screen.getByRole('button', { name: 'CSV' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'JSON' })).toBeDisabled()

    finish()
    await waitFor(() => expect(screen.getByRole('button', { name: 'CSV' })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says so when the download fails, logs why, and clears it on a retry that works', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(api.downloadPriceHistory).mockRejectedValueOnce(new Error('Request failed: 500'))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'CSV' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't download the price history. Please try again.")
    expect(screen.queryByText(/Request failed/)).toBeNull()
    expect(logged).toHaveBeenCalledWith('tracker detail: export failed', {
      trackerId: 7, format: 'csv', error: 'Request failed: 500',
    })
    expect(screen.getByRole('button', { name: 'CSV' })).toBeEnabled()

    vi.mocked(api.downloadPriceHistory).mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(api.downloadPriceHistory).toHaveBeenCalledTimes(2)
  })

  it('shows no failure when the session is over (the page is on its way to sign in)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(api.downloadPriceHistory).mockRejectedValueOnce(new api.SessionExpiredError())
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'CSV' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'CSV' })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(logged).not.toHaveBeenCalledWith('tracker detail: export failed', expect.anything())
  })
})

describe("TrackerDetail: prices in the store's currency", () => {
  const seller = (id: number, url: string, last_price: number) => ({
    id, tracker_id: 7, url, position: id - 1, last_price, last_checked_at: '2026-01-02 14:00:00', last_error: null,
    consecutive_failures: 0, status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00',
  }) as TrackerUrl

  it('a US tracker keeps "$" (loading, then loaded)', async () => {
    renderPage()
    expect(screen.getByText('Loading...')).toBeInTheDocument()
    expect(await screen.findByText('$1299.99')).toBeInTheDocument()
    expect(screen.getByText('$1000.00')).toBeInTheDocument()
  })

  it("a regional tracker shows its currency; each seller and reading goes by its own store", async () => {
    const UK = 'https://www.amazon.co.uk/dp/B0MADEUP01'
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, url: UK, last_price: 41.5, threshold_price: 45 } as Tracker)
    vi.mocked(api.getTrackerUrls).mockResolvedValue([
      seller(1, UK, 41.5),
      seller(2, 'https://www.amazon.de/dp/B0MADEUP01', 47.25),
    ])
    vi.mocked(api.getPriceHistory).mockResolvedValue([
      { id: 1, tracker_id: 7, seller_url: 'https://www.amazon.de/dp/B0MADEUP01', price: 47.25, currency: 'USD', scraped_at: '2026-01-02 13:00:00' },
      { id: 2, tracker_id: 7, seller_url: null, price: 43.1, currency: 'USD', scraped_at: '2026-01-02 14:00:00' },
    ] as PriceRecord[])
    vi.mocked(api.getNotificationHistory).mockResolvedValue([
      { id: 1, tracker_id: 7, tracker_url_id: 2, tracker_name: 'Acme Log Splitter', tracker_url: UK,
        seller_url: 'https://www.amazon.de/dp/B0MADEUP01', price: 39.9, threshold_price: 45, sent_at: '2026-01-02 12:00:00', channel: 'ntfy' },
    ])
    renderPage()
    expect(await screen.findByText('£45.00')).toBeInTheDocument()
    // The tracker's price, and the UK seller's row.
    expect(screen.getAllByText('£41.50').length).toBeGreaterThanOrEqual(2)
    // The German seller, in its row and its reading.
    expect(screen.getAllByText('€47.25').length).toBeGreaterThanOrEqual(2)
    // A reading with no seller goes by the tracker's store.
    expect(screen.getByText('£43.10')).toBeInTheDocument()
    // An alert goes by its seller's store: its price and the saving.
    expect(screen.getByText('€39.90')).toBeInTheDocument()
    expect(screen.getByText('€5.10')).toBeInTheDocument()
    expect(screen.queryByText(/\$\d/)).toBeNull()
  })
})

describe("TrackerDetail: a share link's currency comes from where it led", () => {
  it('amzn.eu/d/... keyed to amazon.co.uk: the page in pounds', async () => {
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, url: 'https://amzn.eu/d/madeUp1', normalized_url: 'amazon.co.uk/dp/b0madeup01' } as Tracker)
    renderPage()
    expect(await screen.findByText('£1299.99')).toBeInTheDocument()
    expect(screen.getByText('£1000.00')).toBeInTheDocument()
  })

  it("a seller on a share link: its row, readings and alerts in its page's currency", async () => {
    const SHARE = 'https://amzn.eu/d/madeUp2'
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, url: 'https://shop.example/w', last_price: 30, threshold_price: 45 } as Tracker)
    vi.mocked(api.getTrackerUrls).mockResolvedValue([
      { id: 1, tracker_id: 7, url: 'https://shop.example/w', position: 0, last_price: 30, last_checked_at: null, last_error: null,
        consecutive_failures: 0, status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00' },
      { id: 2, tracker_id: 7, url: SHARE, position: 1, last_price: 29, last_checked_at: null, last_error: null,
        consecutive_failures: 0, status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
        page_key: 'amazon.de/dp/b0madeup02' },
    ] as TrackerUrl[])
    vi.mocked(api.getPriceHistory).mockResolvedValue([
      { id: 1, tracker_id: 7, seller_url: SHARE, price: 28.75, currency: 'USD', scraped_at: '2026-01-02 13:00:00' },
    ] as PriceRecord[])
    vi.mocked(api.getNotificationHistory).mockResolvedValue([
      { id: 1, tracker_id: 7, tracker_url_id: 2, tracker_name: 'Acme Log Splitter', tracker_url: 'https://shop.example/w',
        seller_url: SHARE, price: 27.5, threshold_price: 45, sent_at: '2026-01-02 12:00:00', channel: 'ntfy' },
    ])
    renderPage()
    expect(await screen.findByText('€29.00')).toBeInTheDocument()
    expect(screen.getByText('€28.75')).toBeInTheDocument()
    expect(screen.getByText('€27.50')).toBeInTheDocument()
    // The tracker itself is a US store.
    expect(screen.getAllByText('$30.00').length).toBeGreaterThanOrEqual(1)
  })

  it("the purchased banner goes by its purchase's seller's currency", async () => {
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, url: 'https://shop.example/w', status: 'purchased' } as Tracker)
    vi.mocked(api.getTrackerUrls).mockResolvedValue([
      { id: 2, tracker_id: 7, url: 'https://amzn.eu/d/madeUp2', position: 1, last_price: 29, last_checked_at: null, last_error: null,
        consecutive_failures: 0, status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
        page_key: 'amazon.de/dp/b0madeup02' },
    ] as TrackerUrl[])
    vi.mocked(api.listPurchases).mockResolvedValue({
      purchases: [{ id: 1, tracker_id: 7, tracker_url_id: 2, purchase_price: 40, quantity: 1, first_price: 52.5,
        purchased_at: '2026-01-02T12:00:00Z', created_at: '2026-01-02T12:00:00Z',
        tracker_name: 'Acme Log Splitter', tracker_url: 'https://shop.example/w', seller_label: 'https://amzn.eu/d/madeUp2' }],
      total: 1,
    })
    renderPage()
    expect(await screen.findByText('€12.50')).toBeInTheDocument()
    expect(screen.getByText(/1 × €40\.00/)).toBeInTheDocument()
  })

  it('a seller in another currency is never marked the lowest', async () => {
    const DE = 'https://www.amazon.de/dp/B0MADEUP01'
    // The tracker's price (30) equals the German seller's euros, not its own seller's dollars.
    vi.mocked(api.getTracker).mockResolvedValue({ ...TRACKER, url: 'https://shop.example/w', last_price: 30 } as Tracker)
    vi.mocked(api.getTrackerUrls).mockResolvedValue([
      { id: 1, tracker_id: 7, url: 'https://shop.example/w', position: 0, last_price: 35, last_checked_at: null, last_error: null,
        consecutive_failures: 0, status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00' },
      { id: 2, tracker_id: 7, url: DE, position: 1, last_price: 30, last_checked_at: null, last_error: null,
        consecutive_failures: 0, status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00' },
    ] as TrackerUrl[])
    renderPage()
    expect(await screen.findByText('€30.00')).toBeInTheDocument()
    expect(screen.queryByText('lowest')).toBeNull()
  })
})

describe('TrackerDetail: public page link', () => {
  it('links to the public page once the slug loads', async () => {
    vi.mocked(api.getTrackerPublicSlug).mockResolvedValue('made-up-widget')
    renderPage()
    const link = await screen.findByRole('link', { name: /view public page/i })
    expect(link.getAttribute('href')).toBe('/p/made-up-widget')
    expect(api.getTrackerPublicSlug).toHaveBeenCalledWith(7)
  })

  it('shows no link, and logs why, when the slug fails to load', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(api.getTrackerPublicSlug).mockRejectedValue(new Error('getTrackerPublicSlug failed: 500'))
    renderPage()
    await screen.findByRole('button', { name: /check now/i })
    await waitFor(() => expect(logged).toHaveBeenCalledWith('Could not load the public page link', expect.any(Error)))
    expect(screen.queryByRole('link', { name: /view public page/i })).toBeNull()
  })
})
