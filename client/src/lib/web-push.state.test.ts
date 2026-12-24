import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { deviceWord, getSubscriptionState, SERVICE_WORKER_TIMEOUT_MS, subscribePush } from './web-push'

// Read when web-push.ts loads, so set before the imports.
vi.hoisted(() => { vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'AAAA') })

// Which answer each device gets, by what its browser says it is and has.

const UA = {
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/137.0.7151.79 Mobile/15E148 Safari/604.1',
  // What an icon on the Home Screen opens: no Version/ or Safari/.
  iphoneApp: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  // The same words on a newer iPad and on a Mac; only the touch screen differs.
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
  androidChrome: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36',
}

function device(opts: { ua: string; touch?: number; push?: boolean; standalone?: 'media' | 'navigator'; permission?: string; subscribed?: boolean }) {
  const define = (target: object, key: string, value: unknown) => Object.defineProperty(target, key, { configurable: true, value })
  define(navigator, 'userAgent', opts.ua)
  define(navigator, 'maxTouchPoints', opts.touch ?? 0)
  if (opts.standalone === 'navigator') define(navigator, 'standalone', true)
  window.matchMedia = vi.fn(() => ({ matches: opts.standalone === 'media' })) as unknown as typeof window.matchMedia
  if (opts.push) {
    const reg = { pushManager: { getSubscription: async () => (opts.subscribed ? {} : null) } }
    define(navigator, 'serviceWorker', { ready: Promise.resolve(reg) })
    define(window, 'PushManager', function PushManager() {})
    define(window, 'Notification', { permission: opts.permission ?? 'default' })
  }
}

const realMatchMedia = window.matchMedia
const clear = () => {
  for (const key of ['userAgent', 'maxTouchPoints', 'standalone', 'serviceWorker']) Reflect.deleteProperty(navigator, key)
  for (const key of ['PushManager', 'Notification']) Reflect.deleteProperty(window, key)
  window.matchMedia = realMatchMedia
}
beforeEach(clear)
afterEach(clear)

it.each([
  ['phone', UA.iphoneSafari, 5],
  ['phone', UA.androidChrome, 5],
  ['tablet', UA.macSafari, 5],
  ['tablet', UA.androidChrome.replace(' Mobile', ''), 5],
  ['computer', UA.macSafari, 0],
] as const)('calls it a %s: %s, touch points %i', (word, ua, touch) => {
  device({ ua, touch })
  expect(deviceWord()).toBe(word)
})

describe('subscribePush', () => {
  it('asks for permission before anything else, and gives up on a service worker that never gets ready', async () => {
    vi.useFakeTimers()
    try {
      device({ ua: UA.androidChrome, push: true })
      const requestPermission = vi.fn(async () => 'granted')
      Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'default', requestPermission } })
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: new Promise(() => {}) } })
      const failed = expect(subscribePush()).rejects.toThrow("Notifications couldn't be set up in this browser.")
      expect(requestPermission).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(SERVICE_WORKER_TIMEOUT_MS)
      await failed
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('getSubscriptionState', () => {
  it.each([
    ['Safari on an iPhone', { ua: UA.iphoneSafari, touch: 5 }],
    ['Chrome on an iPhone', { ua: UA.iphoneChrome, touch: 5 }],
    ['Safari on a newer iPad, which says it is a Mac', { ua: UA.macSafari, touch: 5 }],
    ['a tab that says it has push anyway', { ua: UA.iphoneSafari, touch: 5, push: true }],
  ])('%s: add it to the Home Screen first', async (_, d) => {
    device(d)
    expect(await getSubscriptionState()).toBe('ios-needs-pwa')
  })

  it.each([
    ['media', UA.iphoneApp],
    ['navigator', UA.iphoneApp],
    ['media', UA.macSafari],
  ] as const)('from the Home Screen icon (%s): can be turned on, and shows when it is', async (standalone, ua) => {
    device({ ua, touch: 5, push: true, standalone })
    expect(await getSubscriptionState()).toBe('available')
    device({ ua, touch: 5, push: true, standalone, subscribed: true })
    expect(await getSubscriptionState()).toBe('enabled')
    device({ ua, touch: 5, push: true, standalone, permission: 'denied' })
    expect(await getSubscriptionState()).toBe('permission-denied')
  })

  it('from the icon on an iPhone without push: too old', async () => {
    device({ ua: UA.iphoneApp, touch: 5, standalone: 'media' })
    expect(await getSubscriptionState()).toBe('ios-too-old')
  })

  it('a Mac and an Android phone never see the iPhone steps', async () => {
    device({ ua: UA.macSafari, push: true })
    expect(await getSubscriptionState()).toBe('available')
    device({ ua: UA.androidChrome, touch: 5, push: true })
    expect(await getSubscriptionState()).toBe('available')
    clear()
    device({ ua: UA.macSafari })
    expect(await getSubscriptionState()).toBe('unsupported')
  })
})
