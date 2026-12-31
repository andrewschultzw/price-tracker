import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { checkTracker, deleteTracker } from '../api'
import TrackerCard from './TrackerCard'
import type { StoreChecks, Tracker } from '../types'
import { SessionExpiredError } from '../lib/error-text'
import { formatLocalTime } from '../lib/local-time'

vi.mock('../api', () => ({ checkTracker: vi.fn(), deleteTracker: vi.fn() }))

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
      <TrackerCard tracker={t} sparklineData={[]} onUpdate={() => {}} onDeleted={() => {}} />
    </MemoryRouter>,
  )
}

describe('TrackerCard: the picture', () => {
  it('stands beside the name, in no link of its own', () => {
    renderCard(tracker({ picture_id: 'a'.repeat(32) }))
    const picture = screen.getByTestId('product-picture')
    expect(picture.querySelector('img')).toHaveAttribute('src', `/api/pictures/${'a'.repeat(32)}`)
    expect(picture.closest('a, button')).toBeNull()
    expect(picture.compareDocumentPosition(screen.getByRole('heading')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('an item without one keeps its place', () => {
    renderCard(tracker({ picture_id: null }))
    expect(screen.getByTestId('product-picture').querySelector('svg')).toBeInTheDocument()
  })
})

describe('TrackerCard: the seller message', () => {
  it("a deferral reads in the viewer's local time, as a note rather than an error", () => {
    renderCard(tracker({ last_error: DEFERRED }))
    // The exact local form is local-time.test.ts's job; here, that the card uses it.
    const local = formatLocalTime(new Date('2026-01-02T15:42:00Z'))
    const note = screen.getByText(`Shopify is limiting our checks right now; we'll retry after ${local}.`)
    expect(note.className).not.toMatch(/text-danger/)
    expect(screen.queryByText(/2026-01-02T15:42/)).toBeNull()
  })

  const GONE = { kind: 'listing_gone', needs_you: true, retries: true, next_check_at: null } as const

  it('a failing item says why in plain words, and leads to what can be done', () => {
    renderCard(tracker({ last_error: 'raw detail', consecutive_failures: 3, status: 'error', problem: GONE, stores_needing_you: 1 }))
    expect(screen.getByText('This page is gone from the store.').parentElement!.className).toMatch(/text-danger/)
    expect(screen.getByRole('link', { name: 'Fix this' })).toHaveAttribute('href', '/tracker/1')
    expect(screen.queryByText(/raw detail/)).toBeNull()
  })

  it('one that may fix itself asks for nothing', () => {
    renderCard(tracker({ last_error: 'raw detail', consecutive_failures: 1, problem: { ...GONE, kind: 'timeout', needs_you: false } }))
    expect(screen.getByText("We couldn't load this page. We'll try again.").parentElement!.className).not.toMatch(/text-danger/)
    expect(screen.queryByRole('link', { name: 'Fix this' })).toBeNull()
  })

  it('one bad store among several is a small note, only when it needs a person', () => {
    const many = { last_error: 'raw detail', consecutive_failures: 3, seller_count: 3, problem: null }
    const { unmount } = renderCard(tracker({ ...many, stores_needing_you: 1 }))
    expect(screen.getByText('1 of 3 stores needs a look').className).not.toMatch(/text-danger/)
    unmount()
    renderCard(tracker({ ...many, stores_needing_you: 0, errored_seller_count: 1 }))
    expect(screen.getByText("1 of 3 stores couldn't be checked. We'll try again.").className).not.toMatch(/text-danger/)
    expect(screen.queryByText(/raw detail|needs a look/)).toBeNull()
  })

  it('an item that may fix itself still says that another store needs a look', () => {
    renderCard(tracker({ seller_count: 2, stores_needing_you: 1, problem: { ...GONE, kind: 'timeout', needs_you: false } }))
    expect(screen.getByText('1 of 2 stores needs a look')).toBeInTheDocument()
  })

  it('a paused item shows no old failure', () => {
    renderCard(tracker({ last_error: 'raw detail', status: 'paused', problem: null }))
    expect(screen.queryByText(/raw detail/)).toBeNull()
  })
})

describe("TrackerCard: prices in the store's currency", () => {
  it('a US store keeps "$"', () => {
    renderCard(tracker())
    expect(screen.getByText('$1299.99')).toBeInTheDocument()
    expect(screen.getByText('$1000.00')).toBeInTheDocument()
  })

  it('a regional store shows its own currency for the price and the target', () => {
    render(
      <MemoryRouter>
        <TrackerCard tracker={tracker({ url: 'https://www.amazon.co.uk/dp/B0MADEUP01' })} sparklineData={[]} minPrice={1200} onUpdate={() => {}} onDeleted={() => {}} />
      </MemoryRouter>,
    )
    expect(screen.getByText('£1299.99')).toBeInTheDocument()
    expect(screen.getByText('£1000.00')).toBeInTheDocument()
    expect(screen.getByText('£1200.00')).toBeInTheDocument()
    expect(screen.queryByText(/\$/)).toBeNull()
  })
})

describe("TrackerCard: a share link's currency comes from where it led", () => {
  it('amzn.eu/d/... keyed to amazon.co.uk shows pounds', () => {
    renderCard(tracker({ url: 'https://amzn.eu/d/madeUp1', normalized_url: 'amazon.co.uk/dp/b0madeup01' } as Partial<Tracker>))
    expect(screen.getByText('£1299.99')).toBeInTheDocument()
  })
})

describe('TrackerCard: links', () => {
  const linked = () => tracker({
    seller_count: 2,
    best_seller_url: 'https://other.example/item/9',
    last_error: 'See https://shop.example/help for details',
  })

  it('nests no link or button inside a link (valid HTML)', () => {
    const { container } = renderCard(linked())
    expect(container.querySelectorAll('a a, a button')).toHaveLength(0)
  })

  it('the tracker name opens the tracker; store links open the store in a new tab', () => {
    renderCard(linked())
    expect(screen.getByRole('link', { name: 'Acme Log Splitter' })).toHaveAttribute('href', '/tracker/1')
    for (const href of ['https://shop.example/products/acme', 'https://other.example/item/9', 'https://shop.example/help']) {
      const a = screen.getAllByRole('link').find(l => l.getAttribute('href') === href)
      expect(a, href).toBeDefined()
      expect(a).toHaveAttribute('target', '_blank')
    }
    expect(screen.getByRole('button', { name: /check now/i })).toBeInTheDocument()
  })
})

describe('TrackerCard: clicking the card', () => {
  afterEach(() => vi.restoreAllMocks())

  function renderRouted(t: Tracker) {
    return render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<TrackerCard tracker={t} sparklineData={[]} onUpdate={() => {}} onDeleted={() => {}} />} />
          <Route path="/tracker/:id" element={<div>DETAIL PAGE</div>} />
        </Routes>
      </MemoryRouter>,
    )
  }
  const t = () => tracker({ last_price: 1299.99, best_seller_url: 'https://other.example/item/9', seller_count: 2 })

  it('a click on the card body opens the tracker', () => {
    renderRouted(t())
    fireEvent.click(screen.getByText('$1299.99'))
    expect(screen.getByText('DETAIL PAGE')).toBeInTheDocument()
  })

  it('a click on the picture opens the tracker, a middle click in a new tab', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderRouted(tracker({ picture_id: 'a'.repeat(32) }))
    const img = screen.getByTestId('product-picture').querySelector('img')!
    fireEvent(img, new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(open).toHaveBeenCalledWith('/tracker/1', '_blank', 'noopener')
    fireEvent.click(img)
    expect(screen.getByText('DETAIL PAGE')).toBeInTheDocument()
  })

  it("a click on a store link or the Check button doesn't open the tracker", () => {
    vi.mocked(checkTracker).mockResolvedValue({ ...tracker(), store_checks: {} })
    renderRouted(t())
    fireEvent.click(screen.getByRole('link', { name: 'other.example' }))
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    expect(screen.queryByText('DETAIL PAGE')).toBeNull()
  })

  it("a click on a link inside the card's note doesn't open the tracker", () => {
    renderRouted(tracker({ last_price: 1299.99, last_error: 'See https://shop.example/help for details' }))
    fireEvent.click(screen.getByRole('link', { name: 'https://shop.example/help' }))
    expect(screen.queryByText('DETAIL PAGE')).toBeNull()
  })

  it('a middle click on the card opens the tracker in a new tab; other buttons do nothing', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderRouted(t())
    fireEvent(screen.getByText('$1299.99'), new MouseEvent('auxclick', { bubbles: true, button: 2 }))
    expect(open).not.toHaveBeenCalled()
    fireEvent(screen.getByText('$1299.99'), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(open).toHaveBeenCalledWith('/tracker/1', '_blank', 'noopener')
    expect(screen.queryByText('DETAIL PAGE')).toBeNull()
  })

  it('Ctrl/Cmd-click opens the tracker in a new tab and stays here', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderRouted(t())
    fireEvent.click(screen.getByText('$1299.99'), { metaKey: true })
    expect(open).toHaveBeenCalledWith('/tracker/1', '_blank', 'noopener')
    expect(screen.queryByText('DETAIL PAGE')).toBeNull()
  })

  it("selecting text on the card doesn't open the tracker", () => {
    vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'Acme' } as Selection)
    renderRouted(t())
    fireEvent.click(screen.getByText('$1299.99'))
    expect(screen.queryByText('DETAIL PAGE')).toBeNull()
  })
})

describe('TrackerCard: Check now', () => {
  afterEach(() => vi.restoreAllMocks())

  function renderCheck(onUpdate = vi.fn()) {
    render(
      <MemoryRouter>
        <TrackerCard tracker={tracker()} sparklineData={[]} onUpdate={onUpdate} onDeleted={() => {}} />
      </MemoryRouter>,
    )
    return onUpdate
  }

  it('a successful check refreshes the dashboard and shows no error', async () => {
    vi.mocked(checkTracker).mockResolvedValue({ ...tracker(), store_checks: { 1: 'read' } })
    const onUpdate = renderCheck()
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    await waitFor(() => expect(onUpdate).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a failed check says so on the card and logs it, instead of failing silently', async () => {
    vi.mocked(checkTracker).mockRejectedValue(new Error('HTTP 500: boom'))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onUpdate = renderCheck()
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check this item. Try again.")
    expect(onUpdate).not.toHaveBeenCalled()
    expect(logged).toHaveBeenCalledWith('tracker card: check failed', expect.objectContaining({ trackerId: 1, error: 'HTTP 500: boom' }))
    // The button is usable again, and a retry that works clears the message.
    vi.mocked(checkTracker).mockResolvedValue({ ...tracker(), store_checks: { 1: 'read' } })
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    await waitFor(() => expect(onUpdate).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each<[string, StoreChecks, Partial<Tracker>, string | null]>([
    ['a working item', { 1: 'failed' }, { last_error: "The last check you asked for didn't work." }, "We tried just now, and it didn't work."],
    ['one already failing', { 1: 'failed', 2: 'put_off' }, { problem: { kind: 'timeout', needs_you: false, retries: true, next_check_at: null } }, "We tried just now, and it still didn't work."],
    ['one read at another store', { 1: 'failed', 2: 'read' }, {}, null],
    ['one put off', { 1: 'put_off' }, {}, null],
  ])('says when a check asked for here read nothing: %s', async (_, store_checks, more, words) => {
    vi.mocked(checkTracker).mockResolvedValue({ ...tracker(), store_checks })
    const onUpdate = vi.fn()
    render(<MemoryRouter><TrackerCard tracker={tracker(more)} sparklineData={[]} onUpdate={onUpdate} onDeleted={() => {}} /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    await waitFor(() => expect(onUpdate).toHaveBeenCalled())
    expect(screen.queryByRole('status')?.textContent ?? null).toBe(words)
    // Said once, not again as the item's note.
    expect(screen.queryByText("The last check you asked for didn't work.")).toBeNull()
  })

  it('fresh results from elsewhere (a newer last check) clear a stale failure message', async () => {
    vi.mocked(checkTracker).mockRejectedValue(new Error('network down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const card = (t: Tracker) => (
      <MemoryRouter><TrackerCard tracker={t} sparklineData={[]} onUpdate={() => {}} onDeleted={() => {}} /></MemoryRouter>
    )
    const { rerender } = render(card(tracker()))
    fireEvent.click(screen.getByRole('button', { name: /check now/i }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    // Same last check (an unrelated re-render): the message stays.
    rerender(card(tracker({ name: 'Acme Log Splitter' })))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    rerender(card(tracker({ last_checked_at: '2026-01-02 15:00:00' })))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('TrackerCard: Delete', () => {
  beforeEach(() => { vi.mocked(deleteTracker).mockReset() })
  afterEach(() => vi.restoreAllMocks())

  function renderDelete(more: Partial<Tracker> = {}, answer = true) {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(answer)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const onDeleted = vi.fn()
    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<TrackerCard tracker={tracker(more)} sparklineData={[]} onUpdate={() => {}} onDeleted={onDeleted} />} />
          <Route path="/tracker/:id" element={<div>DETAIL PAGE</div>} />
        </Routes>
      </MemoryRouter>,
    )
    return { ask, open, onDeleted }
  }
  const button = () => screen.getByRole('button', { name: 'Delete Acme Log Splitter' })

  it('asks first, naming the item and what goes with it; "Cancel" sends nothing', () => {
    const { ask, onDeleted } = renderDelete({}, false)
    expect(button()).toHaveAttribute('title', 'Delete')
    fireEvent.click(button())
    expect(ask).toHaveBeenCalledTimes(1)
    const question = ask.mock.calls[0][0]!
    for (const words of ['Delete "Acme Log Splitter"?', "can't be undone", 'price history', 'recorded as bought', 'pause it instead']) {
      expect(question).toContain(words)
    }
    expect(deleteTracker).not.toHaveBeenCalled()
    expect(onDeleted).not.toHaveBeenCalled()
    expect(button()).toBeEnabled()
    expect(screen.queryByText('DETAIL PAGE')).toBeNull()
  })

  it.each(['paused', 'purchased'] as const)("a %s item isn't checked anyway: pausing isn't offered", status => {
    const { ask } = renderDelete({ status }, false)
    fireEvent.click(button())
    expect(ask.mock.calls[0][0]).toContain("can't be undone")
    expect(ask.mock.calls[0][0]).not.toContain('pause')
  })

  it("sends one request, however often it is pressed, and doesn't open the item", async () => {
    let done = () => {}
    vi.mocked(deleteTracker).mockReturnValue(new Promise<void>(r => { done = () => r() }))
    const { ask, open, onDeleted } = renderDelete()
    fireEvent.click(button())
    expect(button()).toBeDisabled()
    fireEvent.click(button())
    fireEvent(button(), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(ask).toHaveBeenCalledTimes(1)
    expect(onDeleted).not.toHaveBeenCalled()
    done()
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(vi.mocked(deleteTracker).mock.calls).toEqual([[1]])
    expect(open).not.toHaveBeenCalled()
    expect(screen.queryByText('DETAIL PAGE')).toBeNull()
  })

  it('a middle click on it opens no tab and deletes nothing', () => {
    const { ask, open } = renderDelete()
    fireEvent(button(), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(open).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  })

  it('a failure is said and logged, and the card stays; trying again clears it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(deleteTracker).mockRejectedValueOnce(new Error('made-up failure')).mockResolvedValueOnce(undefined)
    const { onDeleted } = renderDelete()
    fireEvent.click(button())
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't delete this item. Try again.")
    expect(logged).toHaveBeenCalledWith('tracker card: delete failed', { trackerId: 1, error: 'made-up failure' })
    expect(onDeleted).not.toHaveBeenCalled()
    fireEvent.click(button())
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['a check that worked', { last_checked_at: '2026-02-02 09:00:00' }],
    ['a change to the item', { updated_at: '2026-02-02 09:00:00' }],
  ])('the failure message goes after %s', async (_, change) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(deleteTracker).mockRejectedValue(new Error('made-up failure'))
    const card = (t: Tracker) => (
      <MemoryRouter><TrackerCard tracker={t} sparklineData={[]} onUpdate={() => {}} onDeleted={() => {}} /></MemoryRouter>
    )
    const { rerender } = render(card(tracker()))
    fireEvent.click(button())
    await screen.findByRole('alert')
    rerender(card(tracker()))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    rerender(card(tracker(change)))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('the failure message goes when the next question is cancelled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(deleteTracker).mockRejectedValue(new Error('made-up failure'))
    const { ask } = renderDelete()
    fireEvent.click(button())
    await screen.findByRole('alert')
    ask.mockReturnValue(false)
    fireEvent.click(button())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(deleteTracker).toHaveBeenCalledTimes(1)
  })

  it('one already deleted in another tab is just gone', async () => {
    vi.mocked(deleteTracker).mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }))
    const { onDeleted } = renderDelete()
    fireEvent.click(button())
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a session that ended shows no failure: the page is on its way to sign in', async () => {
    vi.mocked(deleteTracker).mockRejectedValue(new SessionExpiredError())
    const { onDeleted } = renderDelete()
    fireEvent.click(button())
    await waitFor(() => expect(button()).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onDeleted).not.toHaveBeenCalled()
  })
})
