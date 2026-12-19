import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { WebPushSettings } from './WebPushSettings'
import * as api from '../api'

// The settings page on a shared browser: a push subscription another user
// left here isn't shown as "enabled" for the signed-in user. Made-up data.

vi.mock('../api', () => ({
  listWebPushDevices: vi.fn(),
  deleteWebPushDevice: vi.fn(),
  subscribeWebPush: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}))

const DEVICE_ID_LS_KEY = 'price-tracker:web-push-device-id'

function fakeBrowser() {
  const state = { subscribed: true }
  const sub = { unsubscribe: vi.fn(async () => { state.subscribed = false; return true }) }
  const reg = { pushManager: { getSubscription: vi.fn(async () => (state.subscribed ? sub : null)) } }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: vi.fn(async () => reg), ready: Promise.resolve(reg) },
  })
  Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} })
  Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'granted' } })
  return { state, sub }
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(api.getSettings).mockResolvedValue({ web_push_min_confidence: '' } as Awaited<ReturnType<typeof api.getSettings>>)
})
afterEach(() => {
  vi.clearAllMocks()
  Reflect.deleteProperty(navigator, 'serviceWorker')
  Reflect.deleteProperty(window, 'PushManager')
  Reflect.deleteProperty(window, 'Notification')
})

describe('WebPushSettings on a shared browser', () => {
  it("another user's subscription here is turned off and the page offers Enable", async () => {
    const browser = fakeBrowser()
    localStorage.setItem(DEVICE_ID_LS_KEY, '7') // another user's device
    vi.mocked(api.listWebPushDevices).mockResolvedValue([]) // this user's devices

    render(<WebPushSettings />)

    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable' })).toBeTruthy())
    expect(screen.getByText('Receive price alerts as native browser notifications.')).toBeTruthy()
    expect(browser.sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(screen.queryByText("You're receiving push notifications on this device.")).toBeNull()
  })

  it("this user's own subscription shows as enabled", async () => {
    const browser = fakeBrowser()
    localStorage.setItem(DEVICE_ID_LS_KEY, '7')
    vi.mocked(api.listWebPushDevices).mockResolvedValue([
      { id: 7, device_label: 'My laptop', created_at: '2026-01-01 00:00:00', last_used_at: null },
    ])

    render(<WebPushSettings />)

    await waitFor(() => expect(screen.getByRole('button', { name: 'Disable on this device' })).toBeTruthy())
    expect(browser.sub.unsubscribe).not.toHaveBeenCalled()
  })
})
