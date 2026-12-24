import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import * as api from '../api'
import type { NotificationHistoryRow } from '../api'
import Notifications from './Notifications'

// Made-up items and stores only: this repo is public.
const alert = (id: number, over: Partial<NotificationHistoryRow> = {}): NotificationHistoryRow => ({
  id, tracker_id: id, tracker_url_id: id, tracker_name: `Made-up thing ${id}`,
  tracker_url: 'https://shop.example/thing', seller_url: 'https://www.shop.example/thing',
  price: 45, threshold_price: 50, alert_type: 'threshold', sent_at: '2026-01-02 12:00:00', channel: 'ntfy', currency: 'USD', ...over,
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(api, 'markNotificationsRead').mockResolvedValue({ marked: 0 })
})

function show(rows: NotificationHistoryRow[]) {
  vi.spyOn(api, 'getNotificationHistory').mockResolvedValue(rows)
  render(<MemoryRouter><Notifications /></MemoryRouter>)
  expect(screen.getByText('Loading...')).toBeInTheDocument()
}
const cardOf = async (name: string) => within((await screen.findByRole('link', { name })).closest('li')!)

describe('Notifications: why each alert was sent, and how', () => {
  it.each<[NotificationHistoryRow['alert_type'], string]>([
    ['threshold', 'At or below your target'],
    ['low_30d', 'Lowest price in 30 days'],
    ['low_90d', 'Lowest price in 90 days'],
    ['low_all_time', 'Lowest price ever seen'],
    ['back_in_stock', 'Back in stock'],
    [undefined, 'Price alert'],
  ])('%s reads "%s"', async (alert_type, why) => {
    show([alert(1, { alert_type })])
    expect((await cardOf('Made-up thing 1')).getByText(why)).toBeInTheDocument()
  })

  it('says which of the newer rules it was sent for, alone or beside the target, and finds it', async () => {
    show([
      alert(1, { alert_type: 'digest', reason: '15% below its usual $45.00', threshold_price: 0 }),
      alert(2, { alert_type: 'threshold', reason: 'Dropped from $45.00 to $42.50' }),
      alert(3, { alert_type: 'threshold', reason: null }),
    ])
    const first = await cardOf('Made-up thing 1')
    expect(first.getByText('15% below its usual $45.00')).toBeInTheDocument()
    expect(first.queryByText('Price alert')).toBeNull()
    const second = await cardOf('Made-up thing 2')
    expect(second.getByText('At or below your target')).toBeInTheDocument()
    expect(second.getByText('Dropped from $45.00 to $42.50')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'dropped' } })
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Made-up thing 1' })).toBeNull())
    expect(screen.getByRole('link', { name: 'Made-up thing 2' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Made-up thing 3' })).toBeNull()
  })

  it.each([
    ['discord', 'Discord'],
    ['ntfy', 'ntfy'],
    ['webhook', 'Webhook'],
    ['email', 'Email'],
    ['web_push', 'Browser notification'],
    [null, 'Not recorded'],
  ])('sent by %s reads "%s"', async (channel, name) => {
    show([alert(1, { channel })])
    expect((await cardOf('Made-up thing 1')).getByText(name)).toBeInTheDocument()
  })
})

describe('Notifications: each alert', () => {
  beforeEach(() => { vi.stubEnv('TZ', 'America/Chicago') })
  afterEach(() => { vi.unstubAllEnvs() })

  it('links its item and its store, and says when it was sent in local time', async () => {
    show([alert(7, { sent_at: '2026-01-02 03:30:00' })])
    const card = await cardOf('Made-up thing 7')
    expect(card.getByRole('link', { name: 'Made-up thing 7' })).toHaveAttribute('href', '/tracker/7')
    expect(card.getByRole('link', { name: 'shop.example' })).toHaveAttribute('href', 'https://www.shop.example/thing')
    expect(card.getByText(/^Jan 1, 2026, 9:30\sPM$/)).toBeInTheDocument()
  })

  it('a store since removed is named by the page the price was read on, without a link', async () => {
    show([alert(1, { seller_url: null, page_key: 'store.example/p/1' }), alert(2, { seller_url: null, page_key: null })])
    const named = await cardOf('Made-up thing 1')
    expect(named.getByText('store.example')).toBeInTheDocument()
    expect(named.getAllByRole('link')).toHaveLength(1)
    expect((await cardOf('Made-up thing 2')).getByText('Store removed')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'removed' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it("the store's own link names it, not the page the price was read on", async () => {
    show([alert(1, { page_key: 'store.example/p/1' })])
    expect((await cardOf('Made-up thing 1')).getByRole('link', { name: 'shop.example' })).toBeInTheDocument()
  })

  it('says what each figure is, on a card in plain sight', async () => {
    show([alert(1)])
    const card = await cardOf('Made-up thing 1')
    for (const name of ['Price', 'Target', 'Savings', 'Sent by']) {
      expect(card.getByText(name)).not.toHaveClass('sr-only')
      expect(card.getByText(name)).not.toHaveClass('hidden')
    }
    expect(card.getByText('Price').parentElement).toHaveTextContent('Price $45.00')
    expect(card.getByText('Savings').parentElement).toHaveTextContent('Savings $5.00')
  })
})

describe('Notifications: savings', () => {
  it('less than half a cent under the target is none', async () => {
    show([alert(1, { price: 49.997 })])
    expect((await cardOf('Made-up thing 1')).queryByText('Savings')).toBeNull()
  })

  it('an item with no target shows its price, and no target or savings', async () => {
    show([alert(1, { alert_type: 'low_90d', threshold_price: 0 })])
    const card = await cardOf('Made-up thing 1')
    expect(card.getByText('$45.00')).toBeInTheDocument()
    expect(card.queryByText('Target')).toBeNull()
    expect(card.queryByText('Savings')).toBeNull()
    expect(card.queryByText(/\$0\.00|-\$/)).toBeNull()
  })

  it.each([
    ['above', 55],
    ['at', 50],
  ])('a price %s the target shows the target and no savings', async (_where, price) => {
    show([alert(1, { alert_type: 'back_in_stock', price })])
    const card = await cardOf('Made-up thing 1')
    expect(card.getByText('Target')).toBeInTheDocument()
    expect(card.queryByText('Savings')).toBeNull()
  })

  it('a price under the target shows how far under', async () => {
    show([alert(1, { price: 41.5 })])
    const card = await cardOf('Made-up thing 1')
    expect(card.getByText('$50.00')).toBeInTheDocument()
    expect(card.getByText('$8.50')).toBeInTheDocument()
  })
})

describe('Notifications: search', () => {
  const rows = [
    alert(1, { tracker_name: 'Made-up kettle', channel: 'email' }),
    alert(2, { tracker_name: 'Made-up lamp', alert_type: 'back_in_stock' }),
    alert(3, { tracker_name: 'Made-up KETTLE stand', seller_url: 'https://other.example/x' }),
  ]
  const items = () => screen.queryAllByRole('listitem').map(li => within(li).getAllByRole('link')[0].textContent)

  it('finds by item, store, reason and channel, every word, in any case', async () => {
    show(rows)
    const box = await screen.findByRole('searchbox', { name: 'Search alerts' })
    const search = (text: string) => { fireEvent.change(box, { target: { value: text } }); return items() }
    expect(items()).toHaveLength(3)
    expect(search('kettle')).toEqual(['Made-up kettle', 'Made-up KETTLE stand'])
    expect(screen.getByRole('status')).toHaveTextContent('2 of 3 alerts')
    expect(search('kettle EMAIL')).toEqual(['Made-up kettle'])
    expect(search('other.example')).toEqual(['Made-up KETTLE stand'])
    expect(search('stock')).toEqual(['Made-up lamp'])
    expect(search('https://www.other.example/some/page?x=1')).toEqual(['Made-up KETTLE stand'])
    expect(search('www.other.example')).toEqual(['Made-up KETTLE stand'])
    expect(search('   ')).toHaveLength(3)
    expect(screen.getByRole('status')).toHaveTextContent('3 alerts for all your items.')
  })

  it('"record low", as the app calls them elsewhere, finds those and not every "at or below"', async () => {
    show([...rows, alert(4, { tracker_name: 'Made-up vase', alert_type: 'low_all_time' }), alert(5, { tracker_name: 'Made-up mug', alert_type: 'low_30d' })])
    const box = await screen.findByRole('searchbox', { name: 'Search alerts' })
    for (const text of ['record low', 'record', 'low']) {
      fireEvent.change(box, { target: { value: text } })
      expect(items()).toEqual(['Made-up vase', 'Made-up mug'])
    }
    for (const text of ['record-low', '30-day low']) {
      fireEvent.change(box, { target: { value: text } })
      expect(items()).toContain('Made-up mug')
      expect(items()).not.toContain('Made-up kettle')
    }
    fireEvent.change(box, { target: { value: 'all-time low' } })
    expect(items()).toEqual(['Made-up vase'])
    // Part of an item's name is enough.
    fireEvent.change(box, { target: { value: 'ettle' } })
    expect(items()).toHaveLength(2)
  })

  it('says when nothing matches, and gets back to all of them', async () => {
    show(rows)
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search alerts' }), { target: { value: 'toaster' } })
    expect(screen.getByText('No alerts match "toaster".')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show all alerts' }))
    expect(items()).toHaveLength(3)
  })

  it('no alerts: no search box', async () => {
    show([])
    expect(await screen.findByText('No notifications sent yet.')).toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings')
    expect(api.markNotificationsRead).toHaveBeenCalledTimes(1)
  })

  it('asks for as many as the server gives, and says when that is not all', async () => {
    show(Array.from({ length: 500 }, (_, i) => alert(i + 1)))
    expect(await screen.findByText('The latest 500 alerts for all your items.')).toBeInTheDocument()
    expect(api.getNotificationHistory).toHaveBeenCalledWith(undefined, 500)
  })
})
