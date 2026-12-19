import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, waitFor, act } from '@testing-library/react'
import { AuthProvider, useAuth } from './AuthContext'
import * as api from '../api'
import type { User } from '../types'

// A shared browser: user A turned on push here, then user B signs in. B's
// screen must not keep getting A's alerts, and nobody gets pushes they
// didn't turn on themselves. Made-up users only.

vi.mock('../api', () => ({
  getSetupStatus: vi.fn(),
  getMe: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  listWebPushDevices: vi.fn(),
  deleteWebPushDevice: vi.fn(),
  subscribeWebPush: vi.fn(),
}))

const DEVICE_ID_LS_KEY = 'price-tracker:web-push-device-id'

function user(id: number, email: string): User {
  return {
    id, email, display_name: email.split('@')[0], role: 'user', is_active: 1,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  }
}
const A = user(1, 'a@example.test')
const B = user(2, 'b@example.test')

/** A fake browser with a service worker and (optionally) a push subscription. */
function fakeBrowser(subscribed: boolean) {
  const state = { subscribed }
  const sub = { unsubscribe: vi.fn(async () => { state.subscribed = false; return true }) }
  const reg = { pushManager: { getSubscription: vi.fn(async () => (state.subscribed ? sub : null)) } }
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
  vi.mocked(api.getSetupStatus).mockResolvedValue({ needsSetup: false } as Awaited<ReturnType<typeof api.getSetupStatus>>)
  if (who) vi.mocked(api.getMe).mockResolvedValue(who)
  else vi.mocked(api.getMe).mockRejectedValue(new Error('401'))
  render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(auth?.loading).toBe(false))
  expect(auth?.user ?? null).toEqual(who)
}

beforeEach(() => {
  vi.mocked(api.logout).mockResolvedValue({ success: true })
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
  it('A logs out, then B signs in: logging out turns off push here and deletes A\'s device, so B gets nothing of A\'s', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // A's device row
    await renderSignedIn(A)

    await act(async () => { await auth!.logout() })

    expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(api.deleteWebPushDevice).toHaveBeenCalledWith(7)
    // The device is deleted while A's session still exists.
    expect(vi.mocked(api.deleteWebPushDevice).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(api.logout).mock.invocationCallOrder[0])
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBeNull()
    expect(auth!.user).toBeNull()

    vi.mocked(api.login).mockResolvedValue(B)
    await act(async () => { await auth!.login('b@example.test', 'made-up-password') })

    expect(auth!.user).toEqual(B)
    expect(browser.state.subscribed).toBe(false)
    expect(api.subscribeWebPush).not.toHaveBeenCalled()
  })

  it("B signs in while A is still signed in here: A's subscription is turned off, and B isn't subscribed for it", async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // A's device row, not one of B's
    await renderSignedIn(A)
    vi.mocked(api.login).mockResolvedValue(B)
    vi.mocked(api.listWebPushDevices).mockResolvedValue([]) // B's devices

    await act(async () => { await auth!.login('b@example.test', 'made-up-password') })

    expect(auth!.user).toEqual(B)
    expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(browser.state.subscribed).toBe(false)
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBeNull()
    // Never sent to the server as B's, and A's row isn't B's to delete:
    // the server drops it when A's next push finds the endpoint gone.
    expect(api.subscribeWebPush).not.toHaveBeenCalled()
    expect(api.deleteWebPushDevice).not.toHaveBeenCalled()
  })

  it('a subscription with no stored device id is treated as not this user\'s', async () => {
    const browser = fakeBrowser(true)
    await renderSignedIn(null)
    vi.mocked(api.login).mockResolvedValue(B)

    await act(async () => { await auth!.login('b@example.test', 'made-up-password') })

    expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(api.listWebPushDevices).not.toHaveBeenCalled()
  })

  it('the same user signing in again keeps their own subscription', async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(null)
    vi.mocked(api.login).mockResolvedValue(A)
    vi.mocked(api.listWebPushDevices).mockResolvedValue([
      { id: 7, device_label: 'A laptop', created_at: '2026-01-01 00:00:00', last_used_at: null },
    ])

    await act(async () => { await auth!.login('a@example.test', 'made-up-password') })

    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
    expect(browser.state.subscribed).toBe(true)
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBe('7')
  })

  it("sign-in still succeeds if the device list can't be read, and the subscription is left alone and the failure logged", async () => {
    const browser = fakeBrowser(true)
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    await renderSignedIn(null)
    vi.mocked(api.login).mockResolvedValue(B)
    vi.mocked(api.listWebPushDevices).mockRejectedValue(new Error('made-up network error'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await act(async () => { await auth!.login('b@example.test', 'made-up-password') })

    expect(auth!.user).toEqual(B)
    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith("Couldn't check this browser's push subscription after sign-in", expect.any(Error))
    warn.mockRestore()
  })

  it("logging out still completes if turning off push fails, and the failure is logged", async () => {
    const browser = fakeBrowser(true)
    browser.sub.unsubscribe.mockRejectedValueOnce(new Error('made-up browser error'))
    await renderSignedIn(A)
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
    vi.mocked(api.deleteWebPushDevice).mockRejectedValueOnce(Object.assign(new Error('made-up failure'), { status }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await act(async () => { await auth!.logout() })

    expect(auth!.user).toBeNull()
    expect(localStorage.getItem(DEVICE_ID_LS_KEY)).toBeNull()
    if (logged) expect(warn).toHaveBeenCalledWith("Couldn't delete this browser's push device", expect.any(Error))
    else expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('a browser without push support signs in and out without touching push', async () => {
    await renderSignedIn(A)
    await act(async () => { await auth!.logout() })
    vi.mocked(api.login).mockResolvedValue(B)
    await act(async () => { await auth!.login('b@example.test', 'made-up-password') })

    expect(auth!.user).toEqual(B)
    expect(api.listWebPushDevices).not.toHaveBeenCalled()
    expect(api.deleteWebPushDevice).not.toHaveBeenCalled()
  })
})
