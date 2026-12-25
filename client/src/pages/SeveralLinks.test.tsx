import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import * as api from '../api'
import { SessionExpiredError, UNREACHABLE } from '../lib/error-text'
import { newKey } from '../lib/many-links'
import type { ManyLinksGo, ManyLinksLine } from '../types'
import SeveralLinks, { ASK_HIDDEN_MS, ASK_MS } from './SeveralLinks'

// "Several links". Made-up data; the server's side is faked.

vi.mock('../api')
let userId = 1
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: userId } }) }))

const LAMP = 'https://shop.example/lamp'
const KETTLE = 'https://store.example/kettle'
const line = (link: string, state: ManyLinksLine['state'], rest: Partial<ManyLinksLine> = {}): ManyLinksLine => ({ link, state, ...rest })
const go = (lines: ManyLinksLine[], ended: ManyLinksGo['ended'] = null, key = 'go-number-1'): ManyLinksGo => ({ key, ended, lines })
const RUNNING = go([line(LAMP, 'reading'), line(KETTLE, 'waiting')])
const DONE = go([
  line(LAMP, 'added', { tracker_id: 7, name: 'Lamp', price: 24.5, currency: 'EUR' }),
  line(KETTLE, 'there', { tracker_id: 3, name: 'Kettle' }),
], 'done')
const refused = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, code })

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const box = () => screen.getByLabelText('Links to the products') as HTMLTextAreaElement
const paste = (text: string) => fireEvent.change(box(), { target: { value: text } })
const press = async (name: string | RegExp) => {
  fireEvent.click(screen.getByRole('button', { name }))
  await settle()
}
const heading = () => screen.getByRole('heading', { level: 2 })
async function open() {
  const view = render(<MemoryRouter><SeveralLinks /></MemoryRouter>)
  await settle()
  return view
}
const hide = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
  fireEvent(document, new Event('visibilitychange'))
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  sessionStorage.clear()
  userId = 1
  vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: null })
  vi.mocked(api.startManyLinks).mockResolvedValue(RUNNING)
  vi.mocked(api.getManyLinks).mockResolvedValue(RUNNING)
})
afterEach(() => {
  Reflect.deleteProperty(document, 'hidden')
  vi.useRealTimers()
})

describe('starting', () => {
  it('sends one link per line, empty lines left out, and shows how far it is', async () => {
    await open()
    paste(`${LAMP}\n\n  ${KETTLE}  \r\n`)
    expect(screen.getByText('2 links')).toBeInTheDocument()
    await press('Add items')
    expect(api.startManyLinks).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^[\w-]{8,64}$/), [LAMP, KETTLE])
    expect(heading()).toHaveTextContent('0 of 2 done')
    expect(heading()).toHaveFocus()
    expect(screen.getByText('Waiting')).toBeInTheDocument()
  })

  it('nothing pasted, or more than 20 links: says so and sends nothing', async () => {
    await open()
    await press('Add items')
    expect(screen.getByRole('alert')).toHaveTextContent('Paste at least one link.')
    paste(Array.from({ length: 21 }, (_, i) => `${LAMP}-${i}`).join('\n'))
    await press('Add items')
    expect(screen.getByRole('alert')).toHaveTextContent("That's 21 links. Paste at most 20 at a time.")
    expect(api.startManyLinks).not.toHaveBeenCalled()
  })

  it('pressed twice: one start', async () => {
    vi.mocked(api.startManyLinks).mockReturnValue(new Promise(() => {}))
    await open()
    paste(LAMP)
    await press('Add items')
    await press('Starting…')
    expect(api.startManyLinks).toHaveBeenCalledTimes(1)
  })

  it('the answer got lost: the same links are sent again under the same number, other links under a new one', async () => {
    vi.mocked(api.startManyLinks).mockRejectedValue(new Error(UNREACHABLE))
    await open()
    paste(LAMP)
    await press('Add items')
    expect(screen.getByRole('alert')).toHaveTextContent(UNREACHABLE)
    await press('Add items')
    paste(KETTLE)
    await press('Add items')
    const [first, second, third] = vi.mocked(api.startManyLinks).mock.calls.map(c => c[0])
    expect(second).toBe(first)
    expect(third).not.toBe(first)
  })

  it('refused: says why, keeps the links, and a reload has nothing to offer', async () => {
    vi.mocked(api.startManyLinks).mockRejectedValue(refused(429, 'You can add several links 3 times an hour.', 'goes'))
    const { unmount } = await open()
    paste(LAMP)
    await press('Add items')
    expect(screen.getByRole('alert')).toHaveTextContent('You can add several links 3 times an hour.')
    expect(box()).toHaveValue(LAMP)
    unmount()
    await open()
    expect(box()).toBeInTheDocument()
  })

  it('others are still being added (another tab): shows those, and keeps the links for later', async () => {
    vi.mocked(api.startManyLinks).mockRejectedValue(refused(409, 'Your last links are still being added.', 'running'))
    await open()
    paste('https://shop.example/chair')
    vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: RUNNING })
    vi.mocked(api.getManyLinks).mockResolvedValue(DONE)
    await press('Add items')
    expect(screen.getByRole('alert')).toHaveTextContent('still being added')
    expect(heading()).toHaveTextContent('0 of 2 done')
    expect(heading()).toHaveFocus()
    await settle(ASK_MS)
    await press('Add more links')
    expect(box()).toHaveValue('https://shop.example/chair')
  })
})

describe('while it runs', () => {
  beforeEach(() => { vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: RUNNING }) })

  it('a run found on the way back is shown, asked for every 2 seconds, and no more once it is done', async () => {
    await open()
    expect(heading()).toHaveTextContent('0 of 2 done')
    await settle(ASK_MS)
    await settle(ASK_MS)
    expect(api.getManyLinks).toHaveBeenCalledTimes(2)
    vi.mocked(api.getManyLinks).mockResolvedValue(DONE)
    await settle(ASK_MS)
    expect(heading()).toHaveTextContent('All done')
    expect(screen.getByRole('status')).toHaveTextContent('All done. 1 added, 1 you have already.')
    await settle(60_000)
    expect(api.getManyLinks).toHaveBeenCalledTimes(3)
  })

  it('in the background it asks less often, and at once when it is looked at again', async () => {
    await open()
    hide(true)
    await settle(ASK_MS)
    expect(api.getManyLinks).toHaveBeenCalledTimes(1)
    await settle(ASK_HIDDEN_MS - 1)
    expect(api.getManyLinks).toHaveBeenCalledTimes(1)
    hide(false)
    await settle()
    expect(api.getManyLinks).toHaveBeenCalledTimes(2)
  })

  it("the server can't be reached: says so, keeps asking, and takes it back", async () => {
    vi.mocked(api.getManyLinks).mockRejectedValueOnce(new Error(UNREACHABLE))
    await open()
    await settle(ASK_MS)
    expect(screen.getByRole('alert')).toHaveTextContent("We can't reach the server right now.")
    await settle(ASK_MS)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(heading()).toHaveTextContent('0 of 2 done')
  })

  it('signed out meanwhile: stops asking', async () => {
    vi.mocked(api.getManyLinks).mockRejectedValue(new SessionExpiredError())
    await open()
    await settle(60_000)
    expect(api.getManyLinks).toHaveBeenCalledTimes(1)
  })

  it('Stop: the open link is finished, the rest can be added after all', async () => {
    vi.mocked(api.stopManyLinks).mockResolvedValue(RUNNING)
    await open()
    screen.getByRole('button', { name: 'Stop' }).focus()
    await press('Stop')
    expect(screen.getByText('Stopping after the link we have open now.')).toBeInTheDocument()
    vi.mocked(api.getManyLinks).mockResolvedValue(go([DONE.lines[0], line(KETTLE, 'not_done')], 'stopped'))
    await settle(ASK_MS)
    expect(heading()).toHaveTextContent('Stopped')
    expect(heading()).toHaveFocus()
    await press('Add the other link')
    expect(api.startManyLinks).toHaveBeenCalledExactlyOnceWith(expect.any(String), [KETTLE])
  })

  it("Stop didn't get through: says so, and can be pressed again", async () => {
    vi.mocked(api.stopManyLinks).mockRejectedValue(new Error(UNREACHABLE))
    await open()
    await press('Stop')
    expect(screen.getByRole('alert')).toHaveTextContent(`Couldn't stop it. ${UNREACHABLE}`)
    await press('Stop')
    expect(api.stopManyLinks).toHaveBeenCalledTimes(2)
  })
})

describe('interrupted by a restart', () => {
  const HALF = go([DONE.lines[0], line(KETTLE, 'reading'), line('https://shop.example/chair', 'waiting')])

  it('while the page is open: says so, and offers the links without an answer', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: HALF })
    vi.mocked(api.getManyLinks).mockRejectedValue(refused(404, 'Not found'))
    await open()
    await settle(ASK_MS)
    expect(heading()).toHaveTextContent('This was interrupted')
    expect(screen.getAllByText('No answer')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    await press('Add the other 2 links')
    expect(api.startManyLinks).toHaveBeenCalledExactlyOnceWith(expect.any(String), [KETTLE, 'https://shop.example/chair'])
  })

  it('and on coming back to the page, but not for someone else in the same tab', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValueOnce({ go: HALF })
    const first = await open()
    first.unmount()
    const second = await open()
    expect(heading()).toHaveTextContent('This was interrupted')
    second.unmount()
    userId = 2
    await open()
    expect(box()).toBeInTheDocument()
    expect(screen.queryByText(KETTLE)).toBeNull()
  })

  it('more than an hour after we last knew: it may have finished, so it says the result is gone', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValueOnce({ go: HALF })
    const first = await open()
    first.unmount()
    await settle(61 * 60_000)
    await open()
    expect(heading()).toHaveTextContent("We don't have the result any more")
    expect(screen.queryByText(/interrupted/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add the other 2 links' })).toBeInTheDocument()
  })

  it('the same when this device slept with the page open', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: HALF })
    vi.mocked(api.getManyLinks).mockRejectedValue(refused(404, 'Not found'))
    await open()
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000)
    await settle(ASK_MS)
    expect(heading()).toHaveTextContent("We don't have the result any more")
  })

  it('a start whose answer never came is found after a reload', async () => {
    vi.mocked(api.startManyLinks).mockReturnValue(new Promise(() => {}))
    const first = await open()
    paste(LAMP)
    await press('Add items')
    first.unmount()
    await open()
    expect(heading()).toHaveTextContent('This was interrupted')
    expect(screen.getByRole('button', { name: 'Add the other link' })).toBeInTheDocument()
  })

  it('adding the rest is refused: the links are in the form, with the reason', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: null })
    sessionStorage.setItem('many-links', JSON.stringify({ user: 1, go: HALF }))
    vi.mocked(api.startManyLinks).mockRejectedValue(refused(429, 'Too many tries. Try again in an hour.', 'starts'))
    await open()
    await press('Add the other 2 links')
    expect(screen.getByRole('alert')).toHaveTextContent('Too many tries.')
    expect(box()).toHaveValue(`${KETTLE}\nhttps://shop.example/chair`)
  })
})

describe('the result', () => {
  it('says for every link what came of it', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: go([
      ...DONE.lines,
      line('https://shop.example/a', 'added', { tracker_id: 8, name: 'Sold-out mug', price: null, currency: 'USD' }),
      line('https://slow.example/b', 'added_later', { tracker_id: 9, name: 'New item from slow.example' }),
      line(LAMP, 'twice'),
      line('a green lamp', 'not_link'),
      line('https://shop.example/c', 'too_long'),
      line('http://10.0.0.1/', 'not_allowed'),
      line('https://closed.example/d', 'blocked'),
      line('https://slow.example/e', 'slow_limit'),
      line('https://shop.example/f?x=1&y=2', 'unread', { why: "Couldn't find a price on this page." }),
      line('https://shop.example/g', 'not_done'),
    ], 'stopped') })
    await open()
    const texts = screen.getAllByRole('listitem').map(li => li.textContent)
    const says = [
      'Added at €24.50', 'You have this item already.', 'Added. Out of stock right now.', 'Added. The first price comes later.',
      'This link is in your list twice.', "This isn't a link.", 'This link is too long.', "We can't check this address.",
      "This store doesn't let us read its prices.", 'Add this one tomorrow.', "Couldn't read this page. Couldn't find a price on this page.",
      'Not added.',
    ]
    expect(texts).toHaveLength(says.length)
    says.forEach((s, i) => expect(texts[i]).toContain(s))
    expect(screen.getByRole('link', { name: 'Lamp' })).toHaveAttribute('href', '/tracker/7')
    expect(screen.getByRole('link', { name: 'Add it by itself' })).toHaveAttribute('href', `/add?url=${encodeURIComponent('https://shop.example/f?x=1&y=2')}`)
    expect(screen.getAllByText(/No target price is set/)).toHaveLength(1)
  })

  it('put away, it stays away', async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: DONE })
    const { unmount } = await open()
    await press('Add more links')
    expect(box()).toHaveFocus()
    unmount()
    await open()
    expect(box()).toBeInTheDocument()
  })

  it("an account that can't add items any more isn't offered the rest", async () => {
    vi.mocked(api.getLastManyLinks).mockResolvedValue({ go: go([line(LAMP, 'not_done')], 'account') })
    await open()
    expect(screen.getByText(/Your account can't add items right now/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /the other/ })).toBeNull()
  })

  it("the last links couldn't be loaded: says so instead of an empty form", async () => {
    vi.mocked(api.getLastManyLinks).mockRejectedValueOnce(new Error(UNREACHABLE))
    await open()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your last links.")
    await press('Try again')
    expect(box()).toBeInTheDocument()
  })
})

it('a number the server takes, a new one each time', () => {
  expect(newKey()).toMatch(/^[\w-]{8,64}$/)
  expect(newKey()).not.toBe(newKey())
})
