import { describe, it, expect, vi } from 'vitest'
import SW_SOURCE from '../public/sw.js?raw'

// public/sw.js is plain JS served as is; run it against a fake service
// worker `self` and click a notification. Made-up URLs only.
const ORIGIN = 'https://prices.example.test'

type Listener = (e: unknown) => void

function loadWorker(openWindows: Array<{ url: string }> = []) {
  const listeners: Record<string, Listener> = {}
  const opened: string[] = []
  const posted: unknown[] = []
  const focused = vi.fn()
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: Listener) => { listeners[type] = fn },
    clients: {
      matchAll: vi.fn(async () => openWindows.map(w => ({ url: w.url, focus: focused, postMessage: (m: unknown) => posted.push(m) }))),
      openWindow: vi.fn(async (url: string) => { opened.push(url) }),
      claim: vi.fn(),
    },
    registration: { showNotification: vi.fn() },
    skipWaiting: vi.fn(),
  }
  new Function('self', SW_SOURCE)(self)
  async function click(url: unknown): Promise<void> {
    let done: Promise<unknown> = Promise.resolve()
    listeners.notificationclick({
      notification: { close: vi.fn(), data: { url } },
      waitUntil: (p: Promise<unknown>) => { done = p },
    })
    await done
  }
  return { click, opened, posted, focused }
}

describe('sw.js notification click', () => {
  it.each([
    ['/tracker/12', '/tracker/12'],
    [`${ORIGIN}/buy/made-up-token?x=1#top`, '/buy/made-up-token?x=1#top'],
    ['https://other.example.test/phish?a=1', '/phish?a=1'],
    ['//other.example.test/x', '/x'],
    [`${ORIGIN}//other.example.test/x`, '/other.example.test/x'],
    ['/\\other.example.test/x', '/x'], // a backslash reads as "//": another host, so its path only
    ['javascript:alert(1)', '/alert(1)'],
    [undefined, '/'],
  ])('a push linking to %s opens %s on this app', async (link, expected) => {
    const sw = loadWorker()
    await sw.click(link)
    expect(sw.opened).toEqual([expected])
  })

  it("an open app window is focused and sent the same-origin path, not the push's link", async () => {
    const sw = loadWorker([{ url: `${ORIGIN}/` }])
    await sw.click('https://other.example.test/phish')
    expect(sw.focused).toHaveBeenCalledTimes(1)
    expect(sw.posted).toEqual([{ type: 'navigate', url: '/phish' }])
    expect(sw.opened).toEqual([])
  })
})
