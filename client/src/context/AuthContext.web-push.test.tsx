import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, waitFor, act } from '@testing-library/react'
import { AuthProvider, useAuth } from './AuthContext'
import * as api from '../api'
import { LOGOUT_DEVICE_DELETE_TIMEOUT_MS } from '../lib/web-push'
import type { User, WebPushDevice } from '../types'

// A shared browser: user A turned on push here, then user B signs in (or
// registers). B's screen must not keep getting A's alerts, and nobody gets
// pushes they didn't turn on themselves. Made-up users only.

vi.mock('../api', () => ({
  getSetupStatus: vi.fn(),
  getMe: vi.fn(),
  // A rejected getMe here means signed out (App.session-unknown.test covers the rest).
  isSessionUnknown: vi.fn(() => false),
  login: vi.fn(),
  logout: vi.fn(),
  settleSessionChanges: vi.fn(async () => {}),
  LOGOUT_SETTLE_WAIT_MS: 4000,
  listWebPushDevices: vi.fn(),
  deleteWebPushDevice: vi.fn(),
  subscribeWebPush: vi.fn(),
}))

const DEVICE_ID_LS_KEY = 'price-tracker:web-push-device-id'

function user(id: number, email: string, extra: Partial<User> = {}): User {
  return {
    id, email, display_name: email.split('@')[0], role: 'user', is_active: 1,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...extra,
  }
}
const A = user(1, 'a@example.test')
const B = user(2, 'b@example.test')
const A_DEVICE: WebPushDevice = { id: 7, device_label: 'A laptop', created_at: '2026-01-01 00:00:00', last_used_at: null }

// The server's answers depend on who is signed in: /devices lists only
// that user's devices.
let current: User | null = null
const devicesOf = new Map<number, WebPushDevice[]>()

/** A fake browser with a service worker and (optionally) a push subscription. */
function fakeBrowser(subscribed: boolean) {
  const state: { subscribed: boolean; current?: { endpoint: string; unsubscribe: () => Promise<boolean> } } = { subscribed }
  const sub = {
    endpoint: 'https://push.example.test/made-up-old',
    unsubscribe: vi.fn(async () => { state.subscribed = false; return true }),
  }
  const reg = { pushManager: { getSubscription: vi.fn(async () => (state.subscribed ? state.current ?? sub : null)) } }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: vi.fn(async () => reg), ready: Promise.resolve(reg) },
  })
  Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} })
  return { state, sub }
}

let auth: ReturnType<typeof useAuth> | null = null
function Probe() {
  auth = useAuth()
  return null
}
async function renderSignedIn(who: User | null) {
  current = who
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false } as Awaited<ReturnType<typeof api.getSetupStatus>>)
  if (who) vi.mocked(api.getMe).mockResolvedValue(who)
  else vi.mocked(api.getMe).mockRejectedValue(new Error('401'))
  const view = render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(auth?.loading).toBe(false))
  expect(auth?.user ?? null).toEqual(who)
  return view
}
async function signIn(who: User) {
  vi.mocked(api.login).mockImplementationOnce(async () => { current = who; return who })
  await act(async () => { await auth!.login(who.email, 'made-up-password') })
  expect(auth!.user).toEqual(who)
}
/** Let the sign-in check (an effect) finish. */
async function settled() {
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

beforeEach(() => {
  current = null
  devicesOf.clear()
  devicesOf.set(A.id, [A_DEVICE])
  vi.mocked(api.listWebPushDevices).mockImplementation(async () => (current ? devicesOf.get(current.id) ?? [] : []))
  vi.mocked(api.logout).mockImplementation(async () => { current = null; return { success: true } })
  vi.mocked(api.deleteWebPushDevice).mockResolvedValue(undefined)
  localStorage.clear()
})
afterEach(() => {
  vi.clearAllMocks()
  auth = null
  // jsdom has neither; remove the fakes so other tests see a plain browser.
  Reflect.deleteProperty(navigator, 'serviceWorker')
  Reflect.deleteProperty(window, 'PushManager')
})

describe('push on a shared browser', () => {
  it("A logs out, then B signs in: logging out turns off push here and deletes A's device, before the session ends", async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // A's device row
    await renderSignedIn(A)
    await settled()
    expect(browser.sub.unsubscribe).not.toHaveBeenCalled() // A's own, on A's page load

    await act(async () => { await auth!.logout() })

    expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(api.deleteWebPushDevice).toHaveBeenCalledWith(7, expect.any(AbortSignal))
    expect(vi.mocked(api.deleteWebPushDevice).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(api.logout).mock.invocationCallOrder[0])
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBeNull()
    expect(auth!.user).toBeNull()

    await signIn(B)
    await settled()

    expect(browser.state.subscribed).toBe(false)
    expect(api.subscribeWebPush).not.toHaveBeenCalled()
  })

  it("B signs in while A is still signed in here: A's subscription is turned off, and B isn't subscribed for it", async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // A's device row, not one of B's
    await renderSignedIn(A)
    await settled()

    await signIn(B)

    await waitFor(() => expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1))
    expect(browser.state.subscribed).toBe(false)
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBeNull()
    // Never sent to the server as B's, and A's row isn't B's to delete:
    // the server drops it when A's next push finds the endpoint gone.
    expect(api.subscribeWebPush).not.toHaveBeenCalled()
    expect(api.deleteWebPushDevice).not.toHaveBeenCalled()
  })

  it("B registers (setUser, not login) on a browser A left subscribed: A's subscription is turned off", async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(null) // A's session ran out

    await act(async () => { current = B; auth!.setUser(B) })

    await waitFor(() => expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1))
    expect(api.subscribeWebPush).not.toHaveBeenCalled()
  })

  it("a page load with B's session turns off A's subscription", async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')

    await renderSignedIn(B)

    await waitFor(() => expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1))
  })

  it('a user who must change their password is checked once they have changed it', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    const flagged = { ...B, must_change_password: true }
    await renderSignedIn(flagged)
    await settled()
    expect(api.listWebPushDevices).not.toHaveBeenCalled()
    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()

    await act(async () => { auth!.setUser({ ...flagged, must_change_password: false }) })

    await waitFor(() => expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1))
  })

  it('a check that finishes after the user turned push on (new subscription and id) leaves the new one alone', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // A's
    const fresh = { endpoint: 'https://push.example.test/made-up-new', unsubscribe: vi.fn(async () => true) }
    vi.mocked(api.listWebPushDevices).mockImplementationOnce(async () => {
      // Meanwhile B turns push on in this browser: new subscription, new id.
      browser.state.current = fresh
      localStorage.setItem(DEVICE_ID_LS_KEY, '9')
      return []
    })

    await renderSignedIn(B)
    await waitFor(() => expect(api.listWebPushDevices).toHaveBeenCalled())
    await settled()

    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
    expect(fresh.unsubscribe).not.toHaveBeenCalled()
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBe('9')
  })

  it('a check that finishes after the same subscription was stored as the user\'s own (new id, same endpoint) leaves it alone', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // A's row, already gone on the server
    vi.mocked(api.listWebPushDevices).mockImplementationOnce(async () => {
      // Meanwhile B's Enable sends the same endpoint and stores B's new row.
      localStorage.setItem(DEVICE_ID_LS_KEY, '9')
      return []
    })

    await renderSignedIn(B)
    await waitFor(() => expect(api.listWebPushDevices).toHaveBeenCalled())
    await settled()

    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBe('9')
  })

  it('a new subscription made in another tab before its id is stored is left alone', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // still A's id: the other tab hasn't stored its own yet
    const fresh = { endpoint: 'https://push.example.test/made-up-new', unsubscribe: vi.fn(async () => true) }
    vi.mocked(api.listWebPushDevices).mockImplementationOnce(async () => {
      browser.state.current = fresh
      return []
    })

    await renderSignedIn(B)
    await waitFor(() => expect(api.listWebPushDevices).toHaveBeenCalled())
    await settled()

    expect(fresh.unsubscribe).not.toHaveBeenCalled()
    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
  })

  it("a subscription with no stored device id is treated as not this user's", async () => {
    const browser = fakeBrowser(true)
    await renderSignedIn(null)

    await signIn(B)

    await waitFor(() => expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1))
    expect(api.listWebPushDevices).not.toHaveBeenCalled()
  })

  it('the same user signing in again keeps their own subscription', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(null)

    await signIn(A)
    await waitFor(() => expect(api.listWebPushDevices).toHaveBeenCalled())
    await settled()

    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
    expect(browser.state.subscribed).toBe(true)
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBe('7')
  })

  it("if the device list can't be read: signed in anyway, subscription left alone, failure logged, and tried again on the next page load", async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    vi.mocked(api.listWebPushDevices).mockRejectedValueOnce(new Error('made-up network error'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const first = await renderSignedIn(B)
    await waitFor(() => expect(warn).toHaveBeenCalledWith(
      "Couldn't check this browser's push subscription for the signed-in user", expect.any(Error)))
    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
    first.unmount()

    await renderSignedIn(B) // the next page load
    await waitFor(() => expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1))
    warn.mockRestore()
  })

  it('logging out still completes if turning off push fails, and the failure is logged', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // A's own: the page-load check keeps it
    await renderSignedIn(A)
    await settled()
    browser.sub.unsubscribe.mockRejectedValueOnce(new Error('made-up browser error'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await act(async () => { await auth!.logout() })

    expect(api.logout).toHaveBeenCalledTimes(1)
    expect(auth!.user).toBeNull()
    expect(warn).toHaveBeenCalledWith("Couldn't turn off push on this browser while logging out", expect.any(Error))
    warn.mockRestore()
  })

  it.each([
    [404, false],
    [500, true],
  ])('logging out when deleting the device fails with %i: logged out anyway, and the failure logged unless already gone (%s)', async (status, logged) => {
    fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(A)
    await settled()
    vi.mocked(api.deleteWebPushDevice).mockRejectedValueOnce(Object.assign(new Error('made-up failure'), { status }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await act(async () => { await auth!.logout() })

    expect(auth!.user).toBeNull()
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBeNull()
    if (logged) expect(warn).toHaveBeenCalledWith("Couldn't delete this browser's push device", expect.any(Error))
    else expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('a device delete that hangs is abandoned after the timeout, and logging out goes on', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(A)
    await settled()
    // Hangs until aborted, like a stalled request.
    let sent: AbortSignal | undefined
    vi.mocked(api.deleteWebPushDevice).mockImplementationOnce((_id, signal) => new Promise((_resolve, reject) => {
      sent = signal
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('made-up abort'), { name: 'AbortError' })))
    }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let done = false
      const loggingOut = act(async () => { await auth!.logout(); done = true })

      await vi.advanceTimersByTimeAsync(LOGOUT_DEVICE_DELETE_TIMEOUT_MS - 1)
      expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1) // push is off already
      expect(api.logout).not.toHaveBeenCalled()
      expect(done).toBe(false)
      expect(sent?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await loggingOut

      expect(sent?.aborted).toBe(true) // the request itself is cancelled
      expect(api.logout).toHaveBeenCalledTimes(1)
      expect(auth!.user).toBeNull()
      expect(warn).toHaveBeenCalledWith("Couldn't delete this browser's push device", expect.any(Error))
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })

  // A delete that waits on a session renewal doesn't see the abort; a
  // browser's unsubscribe can stall too. Logging out still goes on.
  it.each([
    ['a device delete that ignores the abort', 'delete'],
    ["the browser's own unsubscribe", 'browser'],
  ] as const)('%s hangs: logging out goes on after the timeout', async (_name, hangs) => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(A)
    await settled()
    const never = () => new Promise<never>(() => {})
    if (hangs === 'delete') vi.mocked(api.deleteWebPushDevice).mockImplementationOnce(never)
    else browser.sub.unsubscribe.mockImplementationOnce(never)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const loggingOut = act(async () => { await auth!.logout() })

      await vi.advanceTimersByTimeAsync(LOGOUT_DEVICE_DELETE_TIMEOUT_MS - 1)
      expect(api.logout).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      await loggingOut

      expect(api.logout).toHaveBeenCalledTimes(1)
      expect(auth!.user).toBeNull()
      expect(warn).toHaveBeenCalledWith(
        hangs === 'delete' ? "Couldn't delete this browser's push device" : "Couldn't turn off push on this browser while logging out",
        expect.any(Error),
      )
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })

  it('looking up the service worker hangs: logging out goes on after the timeout', async () => {
    fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(A)
    await settled()
    vi.mocked(navigator.serviceWorker.getRegistration).mockImplementationOnce(() => new Promise(() => {}))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const loggingOut = act(async () => { await auth!.logout() })
      await vi.advanceTimersByTimeAsync(LOGOUT_DEVICE_DELETE_TIMEOUT_MS - 1)
      expect(api.logout).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await loggingOut
      expect(api.logout).toHaveBeenCalledTimes(1)
      expect(auth!.user).toBeNull()
      expect(warn).toHaveBeenCalledWith("Couldn't turn off push on this browser while logging out", expect.any(Error))
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })

  it('logging out waits for a renewal under way after turning push off, then sends the logout', async () => {
    fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(A)
    await settled()
    await act(async () => { await auth!.logout() })

    expect(api.settleSessionChanges).toHaveBeenCalledWith(api.LOGOUT_SETTLE_WAIT_MS)
    const order = (fn: unknown) => vi.mocked(fn as () => unknown).mock.invocationCallOrder[0]
    expect(order(api.deleteWebPushDevice)).toBeLessThan(order(api.settleSessionChanges))
    expect(order(api.settleSessionChanges)).toBeLessThan(order(api.logout))
  })

  it('the logout request is sent only once the renewal wait is over', async () => {
    await renderSignedIn(A)
    let finish!: () => void
    vi.mocked(api.settleSessionChanges).mockImplementationOnce(() => new Promise<void>(r => { finish = r }))
    let done = false
    const loggingOut = act(async () => { await auth!.logout(); done = true })
    await new Promise(r => setTimeout(r, 20))
    expect(api.logout).not.toHaveBeenCalled()
    expect(done).toBe(false)
    finish()
    await loggingOut
    expect(api.logout).toHaveBeenCalledTimes(1)
    expect(auth!.user).toBeNull()
  })

  it('a logout request that fails (a time limit included) leaves the user signed in on screen', async () => {
    await renderSignedIn(A)
    vi.mocked(api.logout).mockRejectedValueOnce(Object.assign(new Error('made-up abort'), { name: 'AbortError' }))
    await act(async () => { await expect(auth!.logout()).rejects.toThrow('made-up abort') })
    expect(auth!.user).toEqual(A)
  })

  it('a browser without push support signs in and out without touching push', async () => {
    await renderSignedIn(A)
    await act(async () => { await auth!.logout() })
    await signIn(B)
    await settled()

    expect(api.listWebPushDevices).not.toHaveBeenCalled()
    expect(api.deleteWebPushDevice).not.toHaveBeenCalled()
  })
})
