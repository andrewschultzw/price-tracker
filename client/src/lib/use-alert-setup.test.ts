import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as api from '../api'
import * as push from './web-push'
import { useAlertSetup } from './use-alert-setup'

// Who is offered alerts, and who is only told theirs are off. Made-up data.

vi.mock('../api')
vi.mock('./web-push')

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.getSettings).mockResolvedValue({})
  vi.mocked(api.listWebPushDevices).mockResolvedValue([])
  vi.mocked(api.getAlertChoices).mockResolvedValue({ email: true, push: true, email_from: 'alerts@example.test' })
  vi.mocked(push.buildHasPushKey).mockReturnValue(true)
  vi.mocked(push.pushSupport).mockReturnValue('ok')
})
const setup = () => renderHook(() => useAlertSetup(true)).result

it('an item and no alerts: offered; closing it asks again whether alerts are on', async () => {
  const result = setup()
  await waitFor(() => expect(result.current.offer).toEqual({ email: true, push: 'ok', emailFrom: 'alerts@example.test' }))
  expect(result.current.off).toBe(false)
  await act(() => result.current.close())
  expect(result.current).toMatchObject({ offer: null, off: true })
  // Turned on elsewhere while the card was open.
  vi.mocked(api.getSettings).mockResolvedValue({ email_recipient: 'dana@household.example' })
  await act(() => result.current.close())
  expect(result.current).toMatchObject({ offer: null, off: false })
})

it('closed, and it cannot be told: does not say alerts are off', async () => {
  const result = setup()
  await waitFor(() => expect(result.current.offer).not.toBeNull())
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(api.getSettings).mockRejectedValue(new Error('No connection.'))
  await act(() => result.current.close())
  expect(result.current).toMatchObject({ offer: null, off: false })
  expect(log).toHaveBeenCalled()
  log.mockRestore()
})

it('no item: nothing is even asked of the server', () => {
  renderHook(() => useAlertSetup(false))
  expect(api.getSettings).not.toHaveBeenCalled()
})

it('answered before: only told that alerts are off', async () => {
  vi.mocked(api.getSettings).mockResolvedValue({ alert_card_answered: 'true' })
  const result = setup()
  await waitFor(() => expect(result.current.off).toBe(true))
  expect(result.current.offer).toBeNull()
})

describe('nothing new for anyone with alerts', () => {
  it.each(['discord_webhook_url', 'ntfy_url', 'generic_webhook_url', 'email_recipient'])('%s', async key => {
    vi.mocked(api.getSettings).mockResolvedValue({ [key]: 'x' })
    const result = setup()
    await act(async () => {})
    expect(result.current).toMatchObject({ offer: null, off: false })
  })

  it('a device with push', async () => {
    vi.mocked(api.listWebPushDevices).mockResolvedValue([{ id: 1, device_label: null, created_at: '', last_used_at: null }])
    const result = setup()
    await act(async () => {})
    expect(result.current).toMatchObject({ offer: null, off: false })
  })
})

it.each([
  ['the settings', () => vi.mocked(api.getSettings).mockRejectedValue(new Error('No connection.'))],
  ['the devices', () => vi.mocked(api.listWebPushDevices).mockRejectedValue(new Error('No connection.'))],
  ['the choices', () => vi.mocked(api.getAlertChoices).mockRejectedValue(new Error('No connection.'))],
])('could not read %s: shows nothing, and logs it', async (_, fail) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  fail()
  const result = setup()
  await waitFor(() => expect(log).toHaveBeenCalled())
  await act(async () => {})
  expect(result.current).toMatchObject({ offer: null, off: false })
  log.mockRestore()
})

describe('what is offered', () => {
  const choices = (email: boolean, canPush: boolean) =>
    vi.mocked(api.getAlertChoices).mockResolvedValue({ email, push: canPush, email_from: null })

  it.each([
    ['no push on the server', () => choices(true, false)],
    ['no push key in the build', () => vi.mocked(push.buildHasPushKey).mockReturnValue(false)],
    ['a browser without push', () => vi.mocked(push.pushSupport).mockReturnValue('unsupported')],
    ['an iPhone that is too old', () => vi.mocked(push.pushSupport).mockReturnValue('ios-too-old')],
  ])('%s: email only', async (_, make) => {
    make()
    const result = setup()
    await waitFor(() => expect(result.current.offer).toMatchObject({ email: true, push: null }))
  })

  it('an iPhone tab: the steps', async () => {
    vi.mocked(push.pushSupport).mockReturnValue('ios-needs-pwa')
    const result = setup()
    await waitFor(() => expect(result.current.offer?.push).toBe('iphone-steps'))
  })

  it('neither: no card', async () => {
    choices(false, false)
    const result = setup()
    await waitFor(() => expect(result.current.off).toBe(true))
    expect(result.current.offer).toBeNull()
  })
})
