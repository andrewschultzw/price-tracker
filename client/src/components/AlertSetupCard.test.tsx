import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as api from '../api'
import * as push from '../lib/web-push'
import type { AlertOffer } from '../lib/use-alert-setup'
import { AlertSetupCard } from './AlertSetupCard'

// The card that offers alerts. Made-up data; the browser's push parts are faked.

vi.mock('../api')
vi.mock('../lib/web-push')
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, email: 'dana@household.example' } }) }))

const BOTH: AlertOffer = { email: true, push: 'ok', emailFrom: 'alerts@example.test' }
const onClose = vi.fn()
const card = (offer: Partial<AlertOffer> = {}) => render(<AlertSetupCard offer={{ ...BOTH, ...offer }} onClose={onClose} />)
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const permission = (value: string) => Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: value } })
const DEVICE = { id: 7, device_label: null, created_at: '2026-01-01 00:00:00', last_used_at: null }

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(push.deviceWord).mockReturnValue('phone')
  vi.mocked(push.storedDeviceId).mockReturnValue(null)
  vi.mocked(push.subscribePush).mockResolvedValue(DEVICE)
  vi.mocked(push.removeDevice).mockResolvedValue(undefined)
  vi.mocked(api.getSettings).mockResolvedValue({})
  vi.mocked(api.updateSettings).mockResolvedValue({})
  vi.mocked(api.testEmail).mockResolvedValue({ success: true })
  permission('granted')
})
afterEach(() => { Reflect.deleteProperty(window, 'Notification') })

async function emailOn() {
  press('Email me')
  press('Turn on and send a test')
  await screen.findByRole('heading', { name: 'Email alerts are on' })
}
async function pushOn() {
  press('Notify me on this phone')
  await screen.findByRole('heading', { name: 'Notifications are on for this phone' })
}

describe('the question', () => {
  it('sends and saves nothing by itself, and says an item already at its target can alert', () => {
    card()
    expect(screen.getByText(/If one is already there, the next check can alert you/)).toBeInTheDocument()
    for (const call of [api.testEmail, api.updateSettings, push.subscribePush]) expect(call).not.toHaveBeenCalled()
  })

  it('offers only what can work', () => {
    const { unmount } = card({ push: null })
    expect(screen.queryByRole('button', { name: /Notify me/ })).toBeNull()
    unmount()
    card({ email: false })
    expect(screen.queryByRole('button', { name: 'Email me' })).toBeNull()
  })

  it('"Not now" is saved, then the card closes', async () => {
    card()
    press('Not now')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.updateSettings).mock.calls).toEqual([[{ alert_card_answered: 'true' }]])
  })

  it('"Not now" that could not be saved says so, and stays', async () => {
    vi.mocked(api.updateSettings).mockRejectedValue(new Error('No connection.'))
    card()
    press('Not now')
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't confirm your answer was saved, so this may show again. No connection.")
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('email', () => {
  it('goes to the account address; the weekly summary stays off unless ticked; says sent, not arrived', async () => {
    card()
    await emailOn()
    expect(api.testEmail).toHaveBeenCalledWith('dana@household.example')
    expect(vi.mocked(api.updateSettings).mock.calls).toEqual([[
      { email_recipient: 'dana@household.example', alert_card_answered: 'true', digest_enabled: 'false' },
    ]])
    expect(screen.getByText(/We sent a test to/)).toHaveTextContent('We sent a test to dana@household.example. Did it arrive?')
  })

  it('ticked: the summary is on, by email; "Turn off" puts both settings back', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ digest_channel: 'ntfy' })
    card()
    press('Email me')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Also send me a weekly summary' }))
    press('Turn on and send a test')
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({ digest_enabled: 'true', digest_channel: 'email' }),
    ))
    fireEvent.click(await screen.findByRole('button', { name: "It didn't arrive" }))
    press('Turn off')
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ email_recipient: '', digest_enabled: '', digest_channel: 'ntfy' }))
  })

  it('unticked, with a saved address that got nothing until now: the summary is off', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ email_recipient: 'Dana<dana@household.example>', email_recipient_refused: 'true' })
    card()
    await emailOn()
    expect(api.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ email_recipient: 'dana@household.example', digest_enabled: 'false' }))
  })

  it('the box is not ticked, even for someone who had the summary once', () => {
    vi.mocked(api.getSettings).mockResolvedValue({ digest_enabled: 'true' })
    card()
    press('Email me')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('unticked after a save whose reply was lost: the summary is off', async () => {
    vi.mocked(api.updateSettings).mockRejectedValueOnce(new Error('No connection.'))
    card()
    press('Email me')
    fireEvent.click(screen.getByRole('checkbox'))
    press('Turn on and send a test')
    await screen.findByRole('alert')
    // It had landed after all.
    vi.mocked(api.getSettings).mockResolvedValue({ email_recipient: 'dana@household.example', digest_enabled: 'true' })
    fireEvent.click(screen.getByRole('checkbox'))
    press('Turn on and send a test')
    await screen.findByRole('heading', { name: 'Email alerts are on' })
    expect(api.updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ digest_enabled: 'false' }))
  })

  it('pressed twice: one test', async () => {
    let done: (r: { success: boolean }) => void = () => {}
    vi.mocked(api.testEmail).mockReturnValue(new Promise(r => { done = r }))
    card()
    press('Email me')
    press('Turn on and send a test')
    for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled()
    done({ success: true })
    await screen.findByRole('heading', { name: 'Email alerts are on' })
    expect(api.testEmail).toHaveBeenCalledTimes(1)
  })

  it('someone who gets the summary already, set up elsewhere meanwhile, keeps it', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ ntfy_url: 'https://ntfy.example/x' })
    card()
    await emailOn()
    expect(vi.mocked(api.updateSettings).mock.calls[0][0]).not.toHaveProperty('digest_enabled')
  })

  it('a test that cannot be sent turns nothing on', async () => {
    vi.mocked(api.testEmail).mockResolvedValue({ success: false, error: 'That address was refused.' })
    card()
    press('Email me')
    press('Turn on and send a test')
    expect(await screen.findByRole('alert')).toHaveTextContent('That address was refused.')
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it('a save that fails: says so, and trying again only saves', async () => {
    vi.mocked(api.updateSettings).mockRejectedValueOnce(new Error('No connection.'))
    card()
    press('Email me')
    press('Turn on and send a test')
    expect(await screen.findByRole('alert')).toHaveTextContent("we couldn't confirm that email alerts are on")
    press('Turn on and send a test')
    await screen.findByRole('heading', { name: 'Email alerts are on' })
    expect(api.testEmail).toHaveBeenCalledTimes(1)
  })

  it('changing the address keeps the old one until the new one is accepted, and leaves the summary alone', async () => {
    card()
    await emailOn()
    vi.mocked(api.updateSettings).mockClear()
    press("It didn't arrive")
    expect(screen.getByText(/spam folder/)).toHaveTextContent('for a message from alerts@example.test')
    press('Change address')
    fireEvent.change(screen.getByLabelText('Send alerts to'), { target: { value: 'dana@work.example' } })
    vi.mocked(api.testEmail).mockResolvedValueOnce({ success: false, error: 'That address was refused.' })
    press('Send a test')
    expect(await screen.findByRole('alert')).toHaveTextContent('That address was refused.')
    expect(api.updateSettings).not.toHaveBeenCalled()
    press('Send a test')
    await screen.findByRole('heading', { name: 'Email alerts are on' })
    expect(vi.mocked(api.updateSettings).mock.calls).toEqual([[{ email_recipient: 'dana@work.example', alert_card_answered: 'true' }]])
  })

  it('a second test that fails changes nothing; "Turn off" puts the summary back as it was', async () => {
    card()
    await emailOn()
    vi.mocked(api.updateSettings).mockClear()
    press("It didn't arrive")
    vi.mocked(api.testEmail).mockRejectedValueOnce(new Error('Too many tests in the last hour. Please try again later.'))
    press('Send again')
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many tests')
    expect(api.updateSettings).not.toHaveBeenCalled()
    press('Turn off')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.updateSettings).toHaveBeenCalledWith({ email_recipient: '', digest_enabled: '' })
  })
})

describe('notifications', () => {
  it('on after the test is sent; then the other choice is offered once', async () => {
    card()
    await pushOn()
    expect(push.testThisDevice).toHaveBeenCalledTimes(1)
    expect(api.updateSettings).toHaveBeenCalledWith({ alert_card_answered: 'true' })
    press('Yes')
    expect(screen.getByRole('heading', { name: 'Want an email too?' })).toBeInTheDocument()
    press('No thanks')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('asks for permission straight from the press, with nothing before it', () => {
    card()
    press('Notify me on this phone')
    expect(push.subscribePush).toHaveBeenCalledTimes(1)
    expect(api.getSettings).not.toHaveBeenCalled()
  })

  it('"Turn off" removes the device, on the server first', async () => {
    card()
    await pushOn()
    press("It didn't arrive")
    press('Turn off')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(push.removeDevice).toHaveBeenCalledWith(7)
    expect(vi.mocked(push.removeDevice).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(push.unsubscribePush).mock.invocationCallOrder[0])
  })

  it('"Turn off" for a device removed elsewhere meanwhile: off here too', async () => {
    card()
    await pushOn()
    press("It didn't arrive")
    vi.mocked(push.removeDevice).mockRejectedValue(Object.assign(new Error('not_found'), { status: 404 }))
    press('Turn off')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(push.unsubscribePush).toHaveBeenCalledTimes(1)
  })

  it('"Turn off" that fails says so, and stays', async () => {
    card()
    await pushOn()
    press("It didn't arrive")
    vi.mocked(push.removeDevice).mockRejectedValue(new Error('No connection.'))
    press('Turn off')
    expect(await screen.findByRole('alert')).toHaveTextContent('No connection.')
    expect(push.unsubscribePush).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('refused: says it cannot ask again, and offers email', async () => {
    vi.mocked(push.subscribePush).mockRejectedValue(new Error('blocked'))
    permission('denied')
    card()
    press('Notify me on this phone')
    expect(await screen.findByRole('heading', { name: 'Notifications are blocked' })).toBeInTheDocument()
    press('Email me instead')
    expect(screen.getByLabelText('Send alerts to')).toBeInTheDocument()
  })

  it('only closed: can be asked again', async () => {
    vi.mocked(push.subscribePush).mockRejectedValue(new Error('blocked'))
    permission('default')
    card()
    press('Notify me on this phone')
    expect(await screen.findByRole('alert')).toHaveTextContent('Press the button to be asked again')
    expect(screen.getByRole('button', { name: 'Notify me on this phone' })).toBeEnabled()
  })

  it.each([
    ['no id', null],
    ['an id left from an ended subscription', 3],
  ])('a test that cannot be sent (%s stored before): turned off again, and nothing saved', async (_, stored) => {
    vi.mocked(push.storedDeviceId).mockReturnValue(stored)
    vi.mocked(push.testThisDevice).mockRejectedValue(new Error('Please try again later.'))
    card()
    press('Notify me on this phone')
    expect(await screen.findByRole('alert')).toHaveTextContent("Notifications aren't on, because the test couldn't be sent. Please try again later.")
    expect(push.unsubscribePush).toHaveBeenCalledTimes(1)
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it('a failed test that cannot be undone: says they may still be on', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(push.testThisDevice).mockRejectedValue(new Error('No connection.'))
    vi.mocked(push.removeDevice).mockRejectedValue(new Error('No connection.'))
    card()
    press('Notify me on this phone')
    expect(await screen.findByRole('alert')).toHaveTextContent('Notifications may still be on: see Settings.')
    expect(push.unsubscribePush).not.toHaveBeenCalled()
    log.mockRestore()
    // Pressed again, now with this card's own id stored: still not "on already".
    vi.mocked(push.storedDeviceId).mockReturnValue(7)
    vi.mocked(push.removeDevice).mockResolvedValue(undefined)
    press('Notify me on this phone')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Notifications aren't on, because the test couldn't be sent."))
    expect(push.unsubscribePush).toHaveBeenCalledTimes(1)
  })

  it('a failed test leaves notifications that were on already as they are', async () => {
    vi.mocked(push.storedDeviceId).mockReturnValue(7)
    vi.mocked(push.testThisDevice).mockRejectedValue(new Error('Please try again later.'))
    card()
    press('Notify me on this phone')
    expect(await screen.findByRole('alert')).toHaveTextContent(/^The test couldn't be sent\. Please try again later\.$/)
    expect(push.unsubscribePush).not.toHaveBeenCalled()
  })

  it('on, but the answer was not saved: says both', async () => {
    vi.mocked(api.updateSettings).mockRejectedValue(new Error('No connection.'))
    card()
    await pushOn()
    expect(await screen.findByRole('alert')).toHaveTextContent("Notifications are on, but we couldn't confirm your answer was saved")
  })

  it('on an iPhone tab: the steps, no permission question, and the card is still unanswered', () => {
    card({ push: 'iphone-steps' })
    press('Notify me on this phone')
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(push.subscribePush).not.toHaveBeenCalled()
    expect(api.updateSettings).not.toHaveBeenCalled()
  })
})
