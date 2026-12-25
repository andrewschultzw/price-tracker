import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import AddTracker, { DETECT_DEBOUNCE_MS } from './AddTracker'
import * as api from '../api'
import type { ScrapeResult } from '../types'
import { formatLocalTime } from '../lib/local-time'
import { replyText } from '../lib/error-text'

const URL_A = 'https://shop.example.com/item/a'
const URL_B = 'https://shop.example.com/item/b'

function renderPage(initial = '/add') {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <AddTracker />
    </MemoryRouter>,
  )
}

const urlInput = () => screen.getByLabelText('Link to the product')
const targetInput = () => screen.getByLabelText(/Target Price/) as HTMLInputElement
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } })
const settle = (ms = DETECT_DEBOUNCE_MS) => act(() => vi.advanceTimersByTimeAsync(ms))

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const found = (price: number, title: string | null = null): ScrapeResult => ({
  price,
  strategy: 'json-ld',
  title,
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.useFakeTimers()
  vi.spyOn(api, 'getLastManyLinks').mockResolvedValue({ go: null })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AddTracker: several links', () => {
  const lines = [{ link: URL_A, state: 'added' as const }, { link: URL_B, state: 'reading' as const }]

  it('a way to the page for several', async () => {
    renderPage()
    await settle()
    expect(screen.getByRole('link', { name: 'Several links' })).toHaveAttribute('href', '/add/several')
    expect(screen.getByRole('link', { name: 'One link' })).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByText(/still being added/)).toBeNull()
  })

  it('says when some are still being added, and no more once they are done', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValueOnce({ go: { key: 'go-number-1', ended: null, lines } })
    const { unmount } = renderPage()
    await settle()
    expect(screen.getByText(/still being added: 1 of 2 done/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See how far it is' })).toHaveAttribute('href', '/add/several')
    unmount()
    vi.mocked(api.getLastManyLinks).mockResolvedValueOnce({ go: { key: 'go-number-1', ended: 'done', lines } })
    renderPage()
    await settle()
    expect(screen.queryByText(/still being added/)).toBeNull()
  })
})

describe('AddTracker: no manual Test button', () => {
  it('has no Test button', () => {
    renderPage()
    expect(screen.queryByRole('button', { name: /^test$/i })).toBeNull()
  })
})

describe("AddTracker: the store's currency", () => {
  it('a US link: "$", as before', () => {
    renderPage()
    expect(screen.getByLabelText('Target Price ($)')).toBeInTheDocument()
  })

  it('a regional link: its sign on the target before any preview', async () => {
    vi.spyOn(api, 'testScrape').mockReturnValue(new Promise(() => {}))
    renderPage()
    type(urlInput(), 'https://www.amazon.co.uk/dp/B0MADEUP01')
    expect(screen.getByLabelText('Target Price (£)')).toBeInTheDocument()
  })

  it("a share link: the preview's currency (where it led) for the price and the target", async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue({ ...found(24.5), currency: 'EUR' })
    renderPage()
    type(urlInput(), 'https://amzn.eu/d/madeUp1')
    await settle()
    expect(screen.getByText(/Found: €24\.50/)).toBeInTheDocument()
    expect(screen.getByLabelText('Target Price (€)')).toBeInTheDocument()
  })
})

describe('AddTracker: auto-detect', () => {
  it('fires once the URL has settled, not on every keystroke', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockResolvedValue(found(50))
    renderPage()
    type(urlInput(), 'https://shop.exa')
    await settle(100)
    type(urlInput(), URL_A)
    await settle(DETECT_DEBOUNCE_MS - 1)
    expect(spy).not.toHaveBeenCalled()
    await settle(1)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(URL_A, undefined, 'new')
    expect(screen.getByText(/Found: \$50\.00/)).toBeInTheDocument()
  })

  it('ignores incomplete URLs', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockResolvedValue(found(50))
    renderPage()
    for (const partial of ['https', 'https://', 'https://www', 'https://www.example.c']) {
      type(urlInput(), partial)
      await settle(DETECT_DEBOUNCE_MS * 2)
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it('does not fire twice for the same URL (including retyping it)', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockResolvedValue(found(50))
    renderPage()
    type(urlInput(), URL_A)
    await settle(DETECT_DEBOUNCE_MS * 2)
    // Same value again, then a edit-and-undo inside the debounce window.
    type(urlInput(), URL_A)
    type(urlInput(), URL_A + 'x')
    type(urlInput(), URL_A)
    await settle(DETECT_DEBOUNCE_MS * 2)
    expect(spy).toHaveBeenCalledTimes(1)
    // Going to B and back to A reuses A's result instead of scraping again.
    type(urlInput(), URL_B)
    await settle(DETECT_DEBOUNCE_MS * 2)
    type(urlInput(), URL_A)
    await settle(DETECT_DEBOUNCE_MS * 2)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls.map(c => c[0])).toEqual([URL_A, URL_B])
  })

  it('ignores a stale response when the URL changed mid-flight', async () => {
    const a = deferred<ScrapeResult>()
    const b = deferred<ScrapeResult>()
    vi.spyOn(api, 'testScrape').mockImplementation(async u => (u === URL_A ? a.promise : b.promise))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    type(urlInput(), URL_B)
    await settle()
    // B answers first, then the late A answer arrives and must be dropped.
    await act(async () => { b.resolve(found(20, 'Product B')) })
    await act(async () => { a.resolve(found(999, 'Product A')) })
    expect(screen.getByText(/Found: \$20\.00/)).toBeInTheDocument()
    expect(screen.queryByText(/999/)).toBeNull()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Product B')
  })

  it('shows loading, then a clear error with a Try again that retries', async () => {
    const first = deferred<ScrapeResult>()
    const spy = vi.spyOn(api, 'testScrape')
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(found(30))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    expect(screen.getByRole('status')).toHaveTextContent(/checking the price/i)
    await act(async () => { first.reject(new Error('Page blocked')) })
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.getByRole('alert')).toHaveTextContent('Page blocked')
    fireEvent.click(screen.getByRole('button', { name: /try again/i }))
    await settle(0)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(screen.getByText(/Found: \$30\.00/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it("shows a retry time from the server in the viewer's local time, not as a raw timestamp", async () => {
    vi.spyOn(api, 'testScrape').mockRejectedValueOnce(
      new Error("Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z."),
    )
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    const expected = formatLocalTime(new Date('2026-01-02T15:42:00Z'))
    expect(screen.getByRole('alert')).toHaveTextContent(`we'll retry after ${expected}.`)
    expect(screen.getByRole('alert')).not.toHaveTextContent('2026-01-02T15:42')
  })

  it('starts detection for a prefilled (share-flow) URL and fills the name', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockResolvedValue(found(42, 'Nice Widget'))
    renderPage(`/add?url=${encodeURIComponent(URL_A)}`)
    await settle()
    expect(spy).toHaveBeenCalledTimes(1)
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Nice Widget')
  })

  it('clears an autofilled name when the URL changes, so it cannot go stale', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValueOnce(found(10, 'Product A')).mockRejectedValueOnce(new Error('nope'))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Product A')
    type(urlInput(), URL_B)
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('')
    await settle()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('')
  })

  it('keeps a typed name when the URL changes', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(10, 'Product A'))
    renderPage()
    type(screen.getByLabelText('Name'), 'Mine')
    type(urlInput(), URL_A)
    await settle()
    type(urlInput(), URL_B)
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Mine')
  })

  it('re-detects on selector blur, not while typing, and keeps the name', async () => {
    const spy = vi.spyOn(api, 'testScrape')
      .mockResolvedValueOnce(found(10, 'Product A'))
      .mockResolvedValueOnce(found(12))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    expect(spy).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    const selector = screen.getByLabelText(/Where the price is/)
    for (const sel of ['.p', '.pr', '.price']) {
      type(selector, sel)
      await settle(DETECT_DEBOUNCE_MS * 2) // pauses longer than the URL debounce
    }
    expect(spy).toHaveBeenCalledTimes(1)
    fireEvent.blur(selector)
    await settle(0)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy).toHaveBeenLastCalledWith(URL_A, '.price', 'new')
    expect(screen.getByText(/Found: \$12\.00/)).toBeInTheDocument()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Product A')
    // Blurring again with nothing changed costs nothing.
    fireEvent.blur(selector)
    await settle()
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('does not scrape on selector blur before any URL was detected', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockResolvedValue(found(10))
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    const selector = screen.getByLabelText(/Where the price is/)
    type(selector, '.price')
    fireEvent.blur(selector)
    await settle()
    expect(spy).not.toHaveBeenCalled()
  })

  it('does not overwrite a name the user typed', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(42, 'Page Title'))
    renderPage()
    type(screen.getByLabelText('Name'), 'My name')
    type(urlInput(), URL_A)
    await settle()
    expect(screen.getByText(/Found/)).toBeInTheDocument()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('My name')
  })
})

describe('AddTracker: condition', () => {
  it('sends the chosen condition with the create, and patches nothing after it', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue({ price: 300, currency: 'USD', strategy: 'json-ld', finalUrl: URL_A } as never)
    const create = vi.spyOn(api, 'createTracker').mockResolvedValue({ id: 7 } as never)
    const listSellers = vi.spyOn(api, 'getTrackerUrls')
    const patch = vi.spyOn(api, 'updateTrackerUrlCondition')
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    fireEvent.change(screen.getByLabelText(/^Condition/), { target: { value: 'open_box' } })
    await settle(0)
    type(screen.getByLabelText('Name'), 'Thing')
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await settle(0)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ url: URL_A, condition: 'open_box' }))
    expect(listSellers).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
  })
})

describe('AddTracker: the condition picks the offer previewed', () => {
  it('previews again for a new condition, shows that price, and drops a target set from the old one', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockImplementation(async (_u, _s, c) => found(c === 'refurb' ? 216 : 249))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    expect(spy).toHaveBeenLastCalledWith(URL_A, undefined, 'new')
    expect(screen.getByText(/Found: \$249\.00/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '10% off' }))
    expect(targetInput().value).toBe('224.10')

    fireEvent.change(screen.getByLabelText(/^Condition/), { target: { value: 'refurb' } })
    await settle(0)
    expect(spy).toHaveBeenLastCalledWith(URL_A, undefined, 'refurb')
    expect(screen.getByText(/Found: \$216\.00/)).toBeInTheDocument()
    expect(targetInput().value).toBe('')

    // Back to New: remembered, not loaded a third time.
    fireEvent.change(screen.getByLabelText(/^Condition/), { target: { value: 'new' } })
    await settle(0)
    expect(screen.getByText(/Found: \$249\.00/)).toBeInTheDocument()
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('chosen while the link is still settling: only the chosen one is previewed', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockResolvedValue(found(216))
    renderPage()
    type(urlInput(), URL_A)
    await settle(200)
    fireEvent.change(screen.getByLabelText(/^Condition/), { target: { value: 'refurb' } })
    await settle()
    expect(spy.mock.calls).toEqual([[URL_A, undefined, 'refurb']])
  })

  it('choosing it before any link loads nothing', async () => {
    const spy = vi.spyOn(api, 'testScrape').mockResolvedValue(found(10))
    renderPage()
    fireEvent.change(screen.getByLabelText(/^Condition/), { target: { value: 'refurb' } })
    await settle()
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('AddTracker: a store read slowly', () => {
  it('shows loading, then a neutral note instead of an error or a price, and still saves', async () => {
    const d = deferred<ScrapeResult>()
    vi.spyOn(api, 'testScrape').mockReturnValue(d.promise)
    const create = vi.spyOn(api, 'createTracker').mockResolvedValue({ id: 7 } as never)
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    screen.getByText('Checking the price…')
    await act(async () => d.resolve({ browserBox: true }))
    expect(screen.queryByText('Checking the price…')).toBeNull()
    // Announced: the note sits in the live region that said "Checking the price…".
    expect(screen.getByRole('status')).toHaveTextContent(/We read this store slowly/)
    expect(screen.getByRole('status')).toHaveTextContent(/the first price comes later/)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Found/)).toBeNull()
    expect(screen.getByRole('button', { name: '10% off' })).toBeDisabled()

    type(screen.getByLabelText('Name'), 'Thing')
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await settle(0)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ url: URL_A, name: 'Thing' }))
  })

  it('drops the note when the URL changes', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValueOnce({ browserBox: true }).mockResolvedValueOnce(found(10))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    screen.getByText(/We read this store slowly/)
    type(urlInput(), URL_B)
    expect(screen.queryByText(/We read this store slowly/)).toBeNull()
    await settle()
    screen.getByText(/Found: \$10\.00/)
  })
})

describe('AddTracker: quick discounts', () => {
  const chip = (percent: number) => screen.getByRole('button', { name: `${percent}% off` })

  it('are disabled until a price has been detected', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(80))
    renderPage()
    for (const p of [5, 10, 15]) expect(chip(p)).toBeDisabled()
    type(urlInput(), URL_A)
    await settle()
    screen.getByText(/Found/)
    for (const p of [5, 10, 15]) expect(chip(p)).toBeEnabled()
  })

  it('stay disabled when the product is out of stock (no price)', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue({ outOfStock: true })
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    screen.getByText(/out of stock/i)
    expect(chip(10)).toBeDisabled()
  })

  it('set the target to the detected price minus the discount, to the cent', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(19.99))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    screen.getByText(/Found/)
    fireEvent.click(chip(15))
    expect(targetInput().value).toBe('16.99')
    expect(chip(15)).toHaveAttribute('aria-pressed', 'true')
    expect(chip(10)).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(chip(5))
    expect(targetInput().value).toBe('18.99')
    expect(chip(5)).toHaveAttribute('aria-pressed', 'true')
    expect(chip(15)).toHaveAttribute('aria-pressed', 'false')
  })

  it('deselect when the price is edited by hand, and manual entry works', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(100))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    screen.getByText(/Found/)
    fireEvent.click(chip(10))
    expect(targetInput().value).toBe('90.00')
    type(targetInput(), '85')
    expect(targetInput().value).toBe('85')
    for (const p of [5, 10, 15]) expect(chip(p)).toHaveAttribute('aria-pressed', 'false')
  })

  it('are cleared (with their price) when the URL changes', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(100))
    renderPage()
    type(urlInput(), URL_A)
    await settle()
    screen.getByText(/Found/)
    fireEvent.click(chip(10))
    type(urlInput(), URL_B)
    expect(targetInput().value).toBe('')
    expect(chip(10)).toBeDisabled()
    expect(chip(10)).toHaveAttribute('aria-pressed', 'false')
  })

  it('leave a manually typed price alone when the URL changes', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(100))
    renderPage()
    type(targetInput(), '70')
    type(urlInput(), URL_A)
    await settle()
    type(urlInput(), URL_B)
    expect(targetInput().value).toBe('70')
  })
})

describe('AddTracker: Advanced section', () => {
  const toggle = () => screen.getByRole('button', { name: 'Advanced' })

  it('is collapsed by default, hiding how often to check and where the price is', () => {
    renderPage()
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText('How often to check')).toBeNull()
    expect(screen.queryByLabelText(/Where the price is/)).toBeNull()
  })

  it('opens and closes on click', () => {
    renderPage()
    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('How often to check')).toBeInTheDocument()
    expect(screen.getByLabelText(/Where the price is/)).toBeInTheDocument()
    fireEvent.click(toggle())
    expect(screen.queryByLabelText('How often to check')).toBeNull()
  })

  it('opens when the server rejects a field that lives under Advanced', async () => {
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(10))
    vi.spyOn(api, 'createTracker').mockRejectedValue(new Error('Invalid css_selector'))
    renderPage()
    type(urlInput(), URL_A)
    type(screen.getByLabelText('Name'), 'Thing')
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await settle(0)
    expect(screen.getByText('Invalid css_selector')).toBeInTheDocument()
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText(/Where the price is/)).toBeInTheDocument()
    // Editing the field clears the error but must not collapse the section
    // under the user's cursor, and the stale message goes away.
    type(screen.getByLabelText(/Where the price is/), '.price')
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText(/Where the price is/)).toBeInTheDocument()
    expect(screen.queryByText('Invalid css_selector')).toBeNull()
  })

  // The sentences the page really gets for the two fields (lib/error-text).
  it.each(['check_interval_minutes', 'css_selector'])('opens for the sentence about %s', async field => {
    const said = replyText({ error: { formErrors: [], fieldErrors: { [field]: ['Invalid input'] } } }, 400)
    vi.spyOn(api, 'testScrape').mockResolvedValue(found(10))
    vi.spyOn(api, 'createTracker').mockRejectedValue(new Error(said))
    renderPage()
    type(urlInput(), URL_A)
    type(screen.getByLabelText('Name'), 'Thing')
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await settle(0)
    expect(screen.getByText(said)).toBeInTheDocument()
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
  })

  it('still submits the values chosen in Advanced', async () => {
    const create = vi.spyOn(api, 'createTracker').mockResolvedValue({ id: 7 } as never)
    renderPage()
    fireEvent.click(toggle())
    type(screen.getByLabelText('How often to check'), '60')
    type(screen.getByLabelText(/Where the price is/), '.price')
    fireEvent.click(toggle()) // collapse again; values must persist
    type(urlInput(), URL_A)
    type(screen.getByLabelText('Name'), 'Thing')
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await settle(0)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ check_interval_minutes: 60, css_selector: '.price' }),
    )
  })
})

describe('AddTracker: Condition select', () => {
  it('is sized to its content, not stretched to the full row', () => {
    renderPage()
    const select = screen.getByLabelText(/Condition/)
    expect(select.className).toContain('w-auto')
    expect(select.className).toContain('max-w-full')
    expect(select.className).not.toMatch(/(^|\s)w-full(\s|$)/)
  })
})
