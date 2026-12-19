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

  // Links whose path the browser could still read as another host: unknown
  // schemes keep backslashes in the path. The check verifies its own result.
  it.each([
    ['foo:\\\\evil.test/x'], ['foo:/\\evil.test'], ['x:\\evil.test'], ['javascript:\\\\evil.test'],
    ['web+a:\\/evil.test'], ['mailto:\\\\evil.test'], ['foo://h/\\\\evil.test'],
    ['foo:\t\\\\evil.test'], ['foo:\\/evil.test/x'], ['foo:/\\/evil.test'], ['x:/\\evil.test'],
    // Its built path resolves to an address that starts with this app's
    // address text but is another host, so a check by text prefix would
    // accept it.
    ['foo:\\\\prices.example.test.evil.test/x'],
  ])('a push linking to %j opens only this app\'s front page', async (link) => {
    const sw = loadWorker()
    await sw.click(link)
    expect(sw.opened).toEqual(['/'])
  })

  // Every link form the security review probed: whatever opens resolves on
  // this app's origin, and is a plain path (no "//" or "/\" start).
  it.each([
    '//evil.test/x', '/\\evil.test/x', '\\\\evil.test/x', '/%2F%2Fevil.test', '/%2f/evil.test',
    '%2F%2Fevil.test', 'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>x</b>',
    ' //evil.test', '\t//evil.test', '\n/\\evil.test', '/\t/evil.test', '/\n/evil.test',
    'https://evil.test/phish', 'http://evil.test:80/x', 'https:evil.test', 'https:/\\evil.test',
    '///evil.test', '/./\\evil.test', '/..//evil.test', '/a/..//evil.test', '/a/../\\evil.test',
    '/%5Cevil.test', '/%5C%5Cevil.test', 'blob:https://evil.test/x', 'file:///etc/passwd',
    '/x?//evil.test', '/x#//evil.test', '?//evil.test', '#//evil.test', '', null, undefined, 42,
    '。evil.test', '/∕∕evil.test', 'ftp://evil.test/', 'about:blank',
    'foo:\\\\evil.test/x', 'foo:/\\evil.test', 'x:\\evil.test', 'javascript:\\\\evil.test',
    'web+a:\\/evil.test', 'foo:%5C%5Cevil.test', 'mailto:\\\\evil.test', 'foo://h/\\\\evil.test',
    'foo:\t\\\\evil.test', 'foo:\\/evil.test/x', 'foo:/\\/evil.test',
  ])('a push linking to %j stays on this app', async (link) => {
    const sw = loadWorker()
    await sw.click(link)
    expect(sw.opened).toHaveLength(1)
    const opened = sw.opened[0]
    expect(new URL(opened, ORIGIN).origin).toBe(ORIGIN)
    expect(opened.startsWith('/')).toBe(true)
    expect(opened.startsWith('//') || opened.startsWith('/\\')).toBe(false)
  })

  // Links that start with this app's own address but go to another host: a
  // check by text prefix would let them through whole. Only the path is kept.
  it.each([
    [`${ORIGIN}.evil.test/x`, '/x'],
    [`${ORIGIN}@evil.test/x`, '/x'],
    [`${ORIGIN}:443@evil.test/x`, '/x'],
    [`${ORIGIN}%2F@evil.test/x`, '/x'],
  ])('a push linking to %j (another host) opens only the path %j here', async (link, path) => {
    expect(link.startsWith(ORIGIN)).toBe(true)
    expect(new URL(link).origin).not.toBe(ORIGIN)
    const sw = loadWorker()
    await sw.click(link)
    expect(sw.opened).toEqual([path])
  })

  it("an open app window is focused and sent the same-origin path, not the push's link", async () => {
    const sw = loadWorker([{ url: `${ORIGIN}/` }])
    await sw.click('https://other.example.test/phish')
    expect(sw.focused).toHaveBeenCalledTimes(1)
    expect(sw.posted).toEqual([{ type: 'navigate', url: '/phish' }])
    expect(sw.opened).toEqual([])
  })
})
