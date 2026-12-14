import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import TrackerCard from './TrackerCard'
import type { Tracker } from '../types'
import { formatLocalTime } from '../lib/local-time'

const DEFERRED = "Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z."

function tracker(overrides: Partial<Tracker> = {}): Tracker {
  return {
    id: 1,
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
    ...overrides,
  } as Tracker
}

function renderCard(t: Tracker) {
  return render(
    <MemoryRouter>
      <TrackerCard tracker={t} sparklineData={[]} onUpdate={() => {}} />
    </MemoryRouter>,
  )
}

describe('TrackerCard: the seller message', () => {
  it("a deferral reads in the viewer's local time, as a note rather than an error", () => {
    renderCard(tracker({ last_error: DEFERRED }))
    // The exact local form is local-time.test.ts's job; here, that the card uses it.
    const local = formatLocalTime(new Date('2026-01-02T15:42:00Z'))
    const note = screen.getByText(`Shopify is limiting our checks right now; we'll retry after ${local}.`)
    expect(note.className).not.toMatch(/text-danger/)
    expect(screen.queryByText(/2026-01-02T15:42/)).toBeNull()
  })

  it('a real error still shows as an error', () => {
    renderCard(tracker({ last_error: 'Could not extract price', consecutive_failures: 2, status: 'error' }))
    expect(screen.getByText('Could not extract price').className).toMatch(/text-danger/)
  })

  it('an active tracker whose message comes from a blocked seller shows it as an error', () => {
    renderCard(tracker({ last_error: 'This store blocks automated requests.', blocked_seller_count: 1 }))
    expect(screen.getByText('This store blocks automated requests.').className).toMatch(/text-danger/)
  })

  it('a blocked tracker still shows its message as an error', () => {
    renderCard(tracker({ last_error: 'This store blocks automated requests.', status: 'blocked' }))
    expect(screen.getByText('This store blocks automated requests.').className).toMatch(/text-danger/)
  })
})
