import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { WebPushSettings } from './WebPushSettings'
import * as api from '../api'

// "Send a test", and what an iPhone shows. Made-up data, a fake browser.

// Read when web-push.ts loads, so set before the imports.
vi.hoisted(() => { vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'AAAA') })
vi.mock('../api', () => ({
  listWebPushDevices: vi.fn(),
  deleteWebPushDevice: vi.fn(),
  subscribeWebPush: vi.fn(),
  testWebPushDevice: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}))

const define = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { configurable: true, value })
const realMatchMedia = window.matchMedia

function subscribedBrowser() {
  let on = true
  const sub = {
    unsubscribe: async () => { on = false; return true },
    toJSON: () => ({ endpoint: 'https://push.example.com/a', keys: { p256dh: 'p', auth: 'a' } }),
  }
  const reg = {
    pushManager: {
      getSubscription: async () => (on ? sub : null),
      subscribe: async () => { on = true; return sub },
    },
  }
  define(navigator, 'serviceWorker', { getRegistration: async () => reg, ready: Promise.resolve(reg) })
  define(window, 'PushManager', function PushManager() {})
  define(window, 'Notification', { permission: 'granted', requestPermission: async () => 'granted' })
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(api.getSettings).mockResolvedValue({})
})
afterEach(() => {
  vi.resetAllMocks()
  for (const key of ['serviceWorker', 'userAgent']) Reflect.deleteProperty(navigator, key)
  for (const key of ['PushManager', 'Notification']) Reflect.deleteProperty(window, key)
  window.matchMedia = realMatchMedia
})

describe('Send a test', () => {
  const DEVICE = { id: 7, device_label: 'My laptop', created_at: '2026-01-01 00:00:00', last_used_at: null }
  async function testButton() {
    subscribedBrowser()
    localStorage.setItem('price-tracker:web-push-device-id', '7')
    vi.mocked(api.listWebPushDevices).mockResolvedValue([DEVICE])
    render(<WebPushSettings />)
    return screen.findByRole('button', { name: 'Send a test' })
  }

  it('goes to this device, and says it was sent, not that it arrived', async () => {
    vi.mocked(api.testWebPushDevice).mockResolvedValue({ success: true })
    fireEvent.click(await testButton())
    expect(screen.getByRole('button', { name: 'Sending...' })).toBeDisabled()
    expect(await screen.findByRole('status')).toHaveTextContent(/^Test sent\. If you don't see it within a minute, check/)
    expect(api.testWebPushDevice).toHaveBeenCalledWith(7)
  })

  it('one the server could not send: says so, and the device stays on', async () => {
    vi.mocked(api.testWebPushDevice).mockResolvedValue({ success: false, error: 'The test could not be sent. Please try again later.' })
    fireEvent.click(await testButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('The test could not be sent. Please try again later.')
    expect(screen.queryByText(/Test sent/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Disable on this device' })).toBeEnabled()
  })

  it('too many: shows what the server says, and keeps a choice not saved yet', async () => {
    vi.mocked(api.testWebPushDevice).mockRejectedValue(new Error('Too many tests in the last hour. Please try again later.'))
    const button = await testButton()
    const level = await screen.findByRole('combobox')
    fireEvent.change(level, { target: { value: 'HIGH' } })
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many tests in the last hour')
    await waitFor(() => expect(api.listWebPushDevices).toHaveBeenCalledTimes(4)) // twice when loading, twice after
    expect(level).toHaveValue('HIGH')
  })

  it("can't be turned off while a test is on its way; turning it off afterwards ends the message", async () => {
    let done: (r: { success: boolean }) => void = () => {}
    vi.mocked(api.testWebPushDevice).mockReturnValue(new Promise(r => { done = r }))
    fireEvent.click(await testButton())
    expect(screen.getByRole('button', { name: 'Disable on this device' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled()
    done({ success: true })
    await screen.findByText(/^Test sent/)
    vi.mocked(api.deleteWebPushDevice).mockResolvedValue(undefined)
    vi.mocked(api.listWebPushDevices).mockResolvedValue([])
    fireEvent.click(screen.getByRole('button', { name: 'Disable on this device' }))
    const enable = await screen.findByRole('button', { name: 'Enable' })
    expect(screen.queryByText(/^Test sent/)).toBeNull()
    // On again: the old message must not come back with it.
    vi.mocked(api.subscribeWebPush).mockResolvedValue(DEVICE)
    vi.mocked(api.listWebPushDevices).mockResolvedValue([DEVICE])
    fireEvent.click(enable)
    expect(await screen.findByRole('button', { name: 'Send a test' })).toBeEnabled()
    expect(screen.queryByText(/^Test sent/)).toBeNull()
  })

  it("a test can't be sent while a device is being removed", async () => {
    let removed: () => void = () => {}
    vi.mocked(api.deleteWebPushDevice).mockReturnValue(new Promise(r => { removed = () => r(undefined) }))
    const button = await testButton()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    expect(button).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled()
    vi.mocked(api.listWebPushDevices).mockResolvedValue([])
    removed()
    expect(await screen.findByRole('button', { name: 'Enable' })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('no connection: one message about the test, which a later test replaces', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const button = await testButton()
    await screen.findByRole('combobox')
    vi.mocked(api.testWebPushDevice).mockRejectedValueOnce(new Error('No connection.'))
    vi.mocked(api.listWebPushDevices).mockRejectedValueOnce(new Error('No connection.'))
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('No connection.')
    await waitFor(() => expect(log).toHaveBeenCalled())
    expect(screen.queryByText(/your push settings/)).toBeNull()
    vi.mocked(api.testWebPushDevice).mockResolvedValue({ success: true })
    fireEvent.click(button)
    expect(await screen.findByText(/^Test sent/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    log.mockRestore()
  })

  it('the device was removed elsewhere: says so and offers Enable again', async () => {
    const button = await testButton()
    vi.mocked(api.testWebPushDevice).mockRejectedValue(Object.assign(new Error('not_found'), { status: 404 }))
    vi.mocked(api.listWebPushDevices).mockResolvedValue([])
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('Notifications are no longer on for this device. Turn them on again.')
    expect(await screen.findByRole('button', { name: 'Enable' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Send a test' })).toBeNull()
  })
})

it('in a tab on an iPhone: the Home Screen steps, and no button that cannot work', async () => {
  define(navigator, 'userAgent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1')
  window.matchMedia = vi.fn(() => ({ matches: false })) as unknown as typeof window.matchMedia
  vi.mocked(api.listWebPushDevices).mockResolvedValue([])
  render(<WebPushSettings />)
  expect(await screen.findByText(/choose "Add to Home Screen"/)).toBeInTheDocument()
  expect(screen.getAllByRole('listitem')).toHaveLength(3)
  expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull()
})
