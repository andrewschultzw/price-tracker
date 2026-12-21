import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import * as api from '../api'
import TrackerDetail from './TrackerDetail'
import type { Tracker } from '../types'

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
  // Optional context card: renders nothing without stats.
  vi.mocked(api.getTrackerPriceStats).mockRejectedValue(new Error('not needed here'))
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
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check this tracker. Try again.")
    expect(screen.getByRole('button', { name: /check now/i })).not.toBeDisabled()
    // The raw error stays out of the page.
    expect(screen.queryByText(/Request failed/)).toBeNull()

    vi.mocked(api.checkTracker).mockResolvedValueOnce(TRACKER)
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(api.checkTracker).toHaveBeenCalledTimes(2)
  })

  it('reloads the tracker after a check that works, with no alert', async () => {
    renderPage()
    const button = await screen.findByRole('button', { name: /check now/i })
    const loadsBefore = vi.mocked(api.getTracker).mock.calls.length
    vi.mocked(api.checkTracker).mockResolvedValueOnce(TRACKER)
    fireEvent.click(button)
    await waitFor(() => expect(vi.mocked(api.getTracker).mock.calls.length).toBeGreaterThan(loadsBefore))
    expect(screen.queryByRole('alert')).toBeNull()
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
