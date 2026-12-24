import { useRef, useState, type ReactNode } from 'react'
import { Bell } from 'lucide-react'
import { getSettings, testEmail, updateSettings } from '../api'
import { useAuth } from '../context/AuthContext'
import { errorText } from '../lib/error-text'
import type { AlertOffer } from '../lib/use-alert-setup'
import { deviceWord, isIOS, removeDevice, storedDeviceId, subscribePush, testThisDevice, unsubscribePush } from '../lib/web-push'

type Channel = 'email' | 'push'
type View =
  | 'ask'      // both choices, and "Not now"
  | 'email'    // the address
  | 'iphone'   // how to get notifications on an iPhone or iPad
  | 'blocked'  // the browser won't ask again
  | 'sent'     // a test went out: did it arrive?
  | 'help'     // it didn't
  | 'other'    // one is on: the other too?

const ANSWERED = { alert_card_answered: 'true' }

/** The error to show, with what it means for the user; null while on the way to sign in. */
function because(meaning: string, err: unknown): string | null {
  const reason = errorText(err)
  return reason && `${meaning} ${reason}`
}

/**
 * Turn push off on this device. The server's row goes first: if that fails,
 * push is still on, here and there, rather than off here and listed there.
 */
async function turnPushOff(id: number): Promise<void> {
  await removeDevice(id).catch(err => {
    if ((err as { status?: number }).status !== 404) throw err // 404: gone already
  })
  await unsubscribePush()
}

function Button({ main = false, ...props }: { main?: boolean; onClick?: () => void; type?: 'submit'; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      {...props}
      className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 ${main
        ? 'bg-primary hover:bg-primary-dark text-white'
        : 'bg-bg border border-border text-text hover:bg-surface-hover'}`}
    />
  )
}

/**
 * Asked once, of someone with an item and no alerts of any kind. Nothing is
 * sent or turned on until they press a button. A choice is on once its test
 * was accepted for sending, which is not the same as having arrived.
 * onClose: finished with, whatever was turned on or off.
 */
export function AlertSetupCard({ offer, onClose }: { offer: AlertOffer; onClose: () => void }) {
  const { user } = useAuth()
  const [view, setView] = useState<View>('ask')
  const [address, setAddress] = useState(user?.email ?? '')
  const [summary, setSummary] = useState(false)
  const [emailOn, setEmailOn] = useState<string | null>(null)
  // This device's id, once notifications are on.
  const [pushOn, setPushOn] = useState<number | null>(null)
  // The choice "sent" and "help" are about.
  const [channel, setChannel] = useState<Channel>('email')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // The last address a test was accepted for: only the save is tried again.
  const accepted = useRef<string | null>(null)
  // The settings as they were before the first save, which may have landed
  // even if its reply was lost.
  const before = useRef<Record<string, string> | null>(null)
  // A device turned on here whose failed test couldn't be undone.
  const leftOn = useRef<number | null>(null)
  // What to put back for "Turn off": the summary settings written here.
  const putBack = useRef<Record<string, string>>({})

  const device = deviceWord()
  const anyOn = emailOn !== null || pushOn !== null
  const other: Channel | null = emailOn === null && offer.email ? 'email' : pushOn === null && offer.push ? 'push' : null

  const show = (next: View) => { setView(next); setError(null); setNote(null) }
  const run = async (step: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      await step()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const notNow = () => run(async () => {
    try {
      await updateSettings(ANSWERED)
    } catch (err) {
      setError(because("We couldn't confirm your answer was saved, so this may show again.", err))
      return
    }
    onClose()
  })

  const turnOnEmail = () => run(async () => {
    const to = address.trim()
    if (accepted.current !== to) {
      const result = await testEmail(to)
      if (!result.success) throw new Error(result.error ?? 'The test could not be sent. Please try again later.')
      accepted.current = to
    }
    const change: Record<string, string> = { email_recipient: to, ...ANSWERED }
    try {
      if (emailOn === null) {
        // The weekly summary is on unless it is turned off, so someone with
        // nowhere to get it until now would start getting it with this
        // address. They get it only if they ticked the box. Someone who gets
        // it already (set up elsewhere since this card came up) keeps it.
        const was = before.current ??= await getSettings()
        const getsIt = !!(was.discord_webhook_url || was.ntfy_url || was.generic_webhook_url || was.email_recipient)
        if (summary || !getsIt) {
          change.digest_enabled = summary ? 'true' : 'false'
          putBack.current.digest_enabled = was.digest_enabled ?? ''
          if (summary && !getsIt && was.digest_channel && was.digest_channel !== 'email') {
            change.digest_channel = 'email'
            putBack.current.digest_channel = was.digest_channel
          }
        }
      }
      await updateSettings(change)
    } catch (err) {
      setError(because(emailOn === null
        ? "The test was sent, but we couldn't confirm that email alerts are on. Press the button to try again."
        : "The test was sent, but we couldn't confirm that the new address was saved. Press the button to try again.", err))
      return
    }
    setEmailOn(to)
    setChannel('email')
    setView('sent')
  })

  const turnOnPush = () => run(async () => {
    const idBefore = storedDeviceId()
    let id: number
    try {
      // First, with nothing awaited before it: a browser only asks for
      // permission straight after a press.
      id = (await subscribePush()).id
    } catch (err) {
      if (Notification.permission === 'denied') { setView('blocked'); return }
      if (Notification.permission === 'default') {
        setError("Your browser's question was closed before you answered it. Press the button to be asked again.")
        return
      }
      throw err
    }
    try {
      await testThisDevice()
    } catch (err) {
      // On already (turned on in another tab): a failed test leaves it alone.
      // Only the same id says so: one left from an ended subscription doesn't,
      // nor does one from an earlier press here.
      if (id === idBefore && id !== leftOn.current) {
        setError(because("The test couldn't be sent.", err))
        return
      }
      try {
        await turnPushOff(id)
      } catch (undo) {
        leftOn.current = id
        console.error('Could not turn push off after a failed test', undo)
        setError(because("The test couldn't be sent. Notifications may still be on: see Settings.", err))
        return
      }
      setError(because("Notifications aren't on, because the test couldn't be sent.", err))
      return
    }
    setPushOn(id)
    setChannel('push')
    setView('sent')
    try {
      await updateSettings(ANSWERED)
    } catch (err) {
      setError(because("Notifications are on, but we couldn't confirm your answer was saved, so this may show again if you turn them off.", err))
    }
  })

  const sendAgain = () => run(async () => {
    if (channel === 'push') {
      await testThisDevice()
    } else {
      const result = await testEmail(emailOn!)
      if (!result.success) throw new Error(result.error ?? 'The test could not be sent. Please try again later.')
    }
    setNote('Sent again.')
  })

  const turnOff = () => run(async () => {
    if (channel === 'push') await turnPushOff(pushOn!)
    else await updateSettings({ email_recipient: '', ...putBack.current })
    onClose()
  })

  const start = (which: Channel) => {
    if (which === 'email') show('email')
    else if (offer.push === 'iphone-steps') show('iphone')
    else turnOnPush()
  }
  const startButton = (which: Channel, words: string, main = true) => (
    <Button main={main} disabled={busy} onClick={() => start(which)}>{words}</Button>
  )
  // From a choice that wasn't finished: back to the question, or, with the other one on, done.
  const back = anyOn
    ? <Button disabled={busy} onClick={() => onClose()}>No thanks</Button>
    : <Button disabled={busy} onClick={() => show('ask')}>Back</Button>

  let title = 'Want to hear when the price drops?'
  let body: ReactNode
  if (view === 'ask') {
    body = (
      <>
        <p>We'll tell you when an item reaches your target or a new low. If one is already there, the next check can alert you about it.</p>
        <div className="flex flex-wrap gap-2 mt-3">
          {offer.email && startButton('email', 'Email me')}
          {offer.push && startButton('push', `Notify me on this ${device}`)}
          <Button disabled={busy} onClick={notNow}>Not now</Button>
        </div>
      </>
    )
  } else if (view === 'email') {
    title = emailOn === null ? 'Email me when the price drops' : 'Change the address'
    body = (
      <form onSubmit={e => { e.preventDefault(); turnOnEmail() }}>
        <label htmlFor="alert-email" className="block mb-1.5">Send alerts to</label>
        <input
          id="alert-email"
          type="email"
          required
          value={address}
          disabled={busy}
          onChange={e => setAddress(e.target.value)}
          className="w-full max-w-sm bg-bg border border-border rounded-lg px-3 py-2 text-text focus:outline-none focus:border-primary"
        />
        {emailOn === null && (
          <label className="flex items-center gap-2 mt-3">
            <input type="checkbox" checked={summary} disabled={busy} onChange={e => setSummary(e.target.checked)} />
            Also send me a weekly summary
          </label>
        )}
        <p className="mt-3">
          {emailOn === null
            ? "We'll send a test to this address, and turn email alerts on."
            : `We'll send a test to the new address. Alerts go to ${emailOn} until that has been sent.`}
        </p>
        <div className="flex flex-wrap gap-2 mt-3">
          <Button main type="submit" disabled={busy}>
            {busy ? 'Sending...' : emailOn === null ? 'Turn on and send a test' : 'Send a test'}
          </Button>
          {emailOn === null ? back : <Button disabled={busy} onClick={() => show('help')}>Back</Button>}
        </div>
      </form>
    )
  } else if (view === 'iphone') {
    title = `Notifications on this ${device}`
    body = (
      <>
        <p>On an iPhone or iPad, these only work once Price Tracker is on your Home Screen:</p>
        <ol className="list-decimal pl-5 mt-2 space-y-1 text-text">
          <li>
            Open your browser's Share menu and choose "Add to Home Screen". If it isn't there, open this page in Safari.
          </li>
          <li>Open Price Tracker from its new icon. Sign in again if it asks.</li>
          <li>{anyOn
            ? 'In Settings there, tap "Enable" under Browser notifications.'
            : `This question is on the dashboard there too. Tap "Notify me on this ${device}".`}</li>
        </ol>
        <p className="mt-2">This needs iOS or iPadOS 16.4 or later.{offer.email && !anyOn && ' Email works without any of this.'}</p>
        <div className="flex flex-wrap gap-2 mt-3">
          {offer.email && !anyOn && startButton('email', 'Email me instead')}
          {anyOn ? <Button onClick={() => onClose()}>Close</Button> : back}
        </div>
      </>
    )
  } else if (view === 'blocked') {
    title = 'Notifications are blocked'
    body = (
      <>
        <p>
          Your browser is blocking notifications from this site, and it won't let us ask again. To allow them:{' '}
          {isIOS()
            ? `in this ${device}'s Settings app, open Notifications, then Price Tracker.`
            : device === 'computer'
              ? 'press the icon beside the web address, and allow notifications for this site.'
              : "in your browser's settings, open the site settings, then Notifications."}{' '}
          Then try again.
        </p>
        <div className="flex flex-wrap gap-2 mt-3">
          {emailOn === null && offer.email && startButton('email', 'Email me instead')}
          {startButton('push', 'Try again', false)}
          {back}
        </div>
      </>
    )
  } else if (view === 'sent') {
    title = channel === 'email' ? 'Email alerts are on' : `Notifications are on for this ${device}`
    body = (
      <>
        <p>
          {channel === 'email'
            ? <>We sent a test to <span className="text-text break-words">{emailOn}</span>. Did it arrive?</>
            : 'We sent a test. Did it arrive?'}
          {channel === 'push' && device === 'computer' && ' Your browser usually has to be running to get them.'}
        </p>
        <div className="flex flex-wrap gap-2 mt-3">
          <Button main disabled={busy} onClick={() => (other ? show('other') : onClose())}>Yes</Button>
          <Button disabled={busy} onClick={() => show('help')}>It didn't arrive</Button>
        </div>
      </>
    )
  } else if (view === 'help') {
    title = "If the test didn't arrive"
    body = (
      <>
        <ul className="list-disc pl-5 space-y-1">
          {channel === 'email' ? (
            <>
              <li>Give it a few minutes, then look in your spam folder{offer.emailFrom && <> for a message from <span className="text-text break-words">{offer.emailFrom}</span></>}.</li>
              <li>Check the address: <span className="text-text break-words">{emailOn}</span></li>
            </>
          ) : (
            <>
              <li>Check that this {device} allows notifications from your browser (or from Price Tracker, if you open it from its own icon).</li>
              <li>Check that Do Not Disturb or Focus is off.</li>
            </>
          )}
        </ul>
        <div className="flex flex-wrap gap-2 mt-3">
          <Button main disabled={busy} onClick={sendAgain}>Send again</Button>
          {channel === 'email' && <Button disabled={busy} onClick={() => show('email')}>Change address</Button>}
          {other && startButton(other, other === 'email' ? 'Use email' : `Use notifications on this ${device}`, false)}
          <Button disabled={busy} onClick={turnOff}>Turn off</Button>
          <Button disabled={busy} onClick={() => onClose()}>Close</Button>
        </div>
      </>
    )
  } else {
    title = other === 'email' ? 'Want an email too?' : `Want notifications on this ${device} too?`
    body = (
      <div className="flex flex-wrap gap-2">
        {other && startButton(other, other === 'email' ? 'Email me too' : 'Notify me too')}
        <Button disabled={busy} onClick={() => onClose()}>No thanks</Button>
      </div>
    )
  }

  return (
    <section aria-labelledby="alert-setup-title" className="bg-surface border border-primary/40 rounded-xl p-4 sm:p-6 mb-6">
      <h2 id="alert-setup-title" className="flex items-center gap-2 text-lg font-semibold mb-2">
        <Bell className="w-5 h-5 text-primary flex-shrink-0" />
        {title}
      </h2>
      <div className="text-sm text-text-muted">{body}</div>
      {error && <p role="alert" className="text-sm text-danger mt-3">{error}</p>}
      {note && <p role="status" className="text-sm text-text mt-3">{note}</p>}
    </section>
  )
}
