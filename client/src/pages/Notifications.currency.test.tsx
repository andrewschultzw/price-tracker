import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import * as api from '../api'
import Notifications from './Notifications'
import type { NotificationHistoryRow } from '../api'

// Made-up trackers only: this repo is public.
const row = (id: number, tracker_url: string, seller_url: string | null, price: number): NotificationHistoryRow => ({
  id, tracker_id: id, tracker_url_id: id, tracker_name: `Made-up thing ${id}`, tracker_url, seller_url,
  price, threshold_price: 50, sent_at: '2026-01-02 12:00:00', channel: 'ntfy', read_at: null,
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(api, 'markNotificationsRead').mockResolvedValue(undefined as never)
})

describe("Notifications: each alert in its store's currency (loading, then loaded)", () => {
  it('a regional seller in its currency, a US one in "$"', async () => {
    vi.spyOn(api, 'getNotificationHistory').mockResolvedValue([
      row(1, 'https://www.amazon.co.uk/dp/B0MADEUP01', 'https://www.amazon.co.uk/dp/B0MADEUP01', 41.5),
      // No seller recorded: the tracker's store decides.
      row(2, 'https://www.amazon.ca/dp/B0MADEUP02', null, 45),
      row(3, 'https://shop.example/products/widget', 'https://shop.example/products/widget', 40),
    ])
    render(<MemoryRouter><Notifications /></MemoryRouter>)
    expect(await screen.findByText('£41.50')).toBeInTheDocument()
    expect(screen.getByText('£50.00')).toBeInTheDocument()
    expect(screen.getByText('£8.50')).toBeInTheDocument()
    expect(screen.getByText('CA$45.00')).toBeInTheDocument()
    expect(screen.getByText('$40.00')).toBeInTheDocument()
    expect(screen.getByText('$10.00')).toBeInTheDocument()
  })

  it("the server's currency (the page the price was read on) beats the links", async () => {
    // The seller link is a US one, but the price was read on a euro page
    // after a redirect: the server sends that page's currency.
    vi.spyOn(api, 'getNotificationHistory').mockResolvedValue([
      { ...row(4, 'https://shop.example/products/thing', 'https://shop.example/products/thing', 40), currency: 'EUR' },
    ])
    render(<MemoryRouter><Notifications /></MemoryRouter>)
    expect(await screen.findByText('€40.00')).toBeInTheDocument()
    expect(screen.getByText('€50.00')).toBeInTheDocument()
    expect(screen.queryByText('$40.00')).not.toBeInTheDocument()
  })
})
