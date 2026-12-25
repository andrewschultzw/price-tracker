import { useState } from 'react'
import type { ReactNode } from 'react'
import { ChevronRight, Download, Pause, Play, ShoppingBag, Trash2, Zap } from 'lucide-react'
import { deleteTracker, downloadPriceHistory, setTrackerArm, updateTracker, SessionExpiredError } from '../api'
import { doorbusterState } from '../lib/doorbuster'
import { errorText } from '../lib/error-text'
import type { Tracker } from '../types'

interface Props {
  tracker: Tracker
  /** Whether arming can do anything for this tracker, or is on already. */
  showArm: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Read the tracker again after a change. */
  onChanged: () => Promise<void>
  onDeleted: () => void
}

/** The rarely needed controls, closed until asked for. */
export function MoreTools({ tracker, showArm, open, onOpenChange, onChanged, onDeleted }: Props) {
  return (
    <details
      id="more-tools"
      open={open}
      onToggle={e => onOpenChange(e.currentTarget.open)}
      className="group bg-surface border border-border rounded-xl mb-6"
    >
      <summary className="flex items-center gap-2 p-4 sm:px-6 cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <ChevronRight className="w-5 h-5 text-text-muted transition-transform group-open:rotate-90 flex-shrink-0" />
        <h2 className="text-lg font-semibold flex-shrink-0">More tools</h2>
        <span className="text-xs text-text-muted">
          Doorbuster, {showArm ? 'buying help, ' : ''}downloads, pause, delete
        </span>
      </summary>
      <div className="px-4 sm:px-6 pb-4 sm:pb-6 divide-y divide-border">
        {/* A saved change starts its form afresh; anything else leaves what was typed. */}
        <Doorbuster
          key={`doorbuster ${tracker.id} ${tracker.doorbuster_start_at} ${tracker.doorbuster_end_at} ${tracker.doorbuster_interval_minutes}`}
          tracker={tracker}
          onChanged={onChanged}
        />
        {showArm && <Arm key={`arm ${tracker.id} ${tracker.buy_quantity}`} tracker={tracker} onChanged={onChanged} />}
        <Downloads tracker={tracker} />
        <PauseAndDelete tracker={tracker} onChanged={onChanged} onDeleted={onDeleted} />
      </div>
    </details>
  )
}

function Tool({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <section className="py-4 first:pt-0 last:pb-0">
      <h3 className="flex items-center gap-2 font-semibold mb-2">{icon}{title}</h3>
      {children}
    </section>
  )
}

function Problem({ children }: { children: ReactNode }) {
  return <p role="alert" className="mt-3 text-sm rounded-lg px-3 py-2 text-danger bg-danger/10">{children}</p>
}

/** Runs one change at a time; a failure is logged and said, never dropped. */
function useChange(trackerId: number) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (what: string, call: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      await call()
      return true
    } catch (err) {
      const reason = errorText(err)
      if (reason !== null) {
        console.error('tracker detail: change failed', { trackerId, what, error: reason })
        setError(`Couldn't ${what}. ${reason}`)
      }
      return false
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, setError, run }
}

const FIELD = 'block w-full mt-1 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text focus:outline-none focus:border-primary'
const PLAIN = 'flex items-center gap-2 px-4 py-2 bg-surface-hover text-text-muted hover:text-text rounded-lg text-sm font-medium transition-colors disabled:opacity-50'

/** An ISO instant as a datetime-local value (local time), or '' for none. */
function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A datetime-local value (local time) as an ISO instant, or null for none. */
function fromLocalInput(local: string): string | null {
  const d = new Date(local)
  return local && !Number.isNaN(d.getTime()) ? d.toISOString() : null
}

function Doorbuster({ tracker, onChanged }: Pick<Props, 'tracker' | 'onChanged'>) {
  const [start, setStart] = useState(() => toLocalInput(tracker.doorbuster_start_at))
  const [end, setEnd] = useState(() => toLocalInput(tracker.doorbuster_end_at))
  const [interval, setInterval] = useState(() => tracker.doorbuster_interval_minutes?.toString() ?? '')
  const { busy, error, setError, run } = useChange(tracker.id)
  const usual = tracker.check_interval_minutes
  const window = doorbusterState(tracker)

  const save = async () => {
    const startIso = fromLocalInput(start)
    const endIso = fromLocalInput(end)
    const minutes = parseInt(interval)
    if (!startIso || !endIso || !(minutes >= 1)) {
      setError('Fill in all three. The minutes must be 1 or more.')
      return
    }
    if (startIso >= endIso) {
      setError('The start must be before the end.')
      return
    }
    const saved = await run('save the Doorbuster times', () => updateTracker(tracker.id, {
      doorbuster_start_at: startIso, doorbuster_end_at: endIso, doorbuster_interval_minutes: minutes,
    }))
    if (saved) await onChanged()
  }

  const clear = async () => {
    const cleared = await run('turn Doorbuster off', () => updateTracker(tracker.id, {
      doorbuster_start_at: null, doorbuster_end_at: null, doorbuster_interval_minutes: null,
    }))
    if (cleared) await onChanged()
  }

  return (
    <Tool icon={<Zap className="w-4 h-4 text-warning" />} title="Doorbuster">
      <p className="text-text-muted text-sm mb-3">
        Check more often for a while, instead of every{' '}
        {usual >= 60 ? `${usual / 60} ${usual === 60 ? 'hour' : 'hours'}` : `${usual} minutes`}.
        {window?.state === 'ended' && ` The last one ended ${window.end.toLocaleString()}.`}
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3 text-xs text-text-muted">
        <label>Start<input type="datetime-local" value={start} onChange={e => setStart(e.target.value)} className={FIELD} /></label>
        <label>End<input type="datetime-local" value={end} onChange={e => setEnd(e.target.value)} className={FIELD} /></label>
        <label>
          Check every (minutes)
          <input type="number" min={1} step={1} placeholder="3" value={interval} onChange={e => setInterval(e.target.value)} className={FIELD} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={save} disabled={busy} aria-label={busy ? undefined : 'Save Doorbuster'} className="px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50">
          {busy ? 'Saving...' : 'Save'}
        </button>
        {(tracker.doorbuster_start_at || tracker.doorbuster_end_at || tracker.doorbuster_interval_minutes) && (
          <button onClick={clear} disabled={busy} className={PLAIN}>{window?.state === 'ended' ? 'Clear it' : 'Turn off Doorbuster'}</button>
        )}
      </div>
      {error && <Problem>{error}</Problem>}
    </Tool>
  )
}

function Arm({ tracker, onChanged }: Pick<Props, 'tracker' | 'onChanged'>) {
  const [quantity, setQuantity] = useState(() => String(tracker.buy_quantity ?? 1))
  const { busy, error, run } = useChange(tracker.id)
  const armed = !!tracker.buy_armed

  const toggle = async () => {
    const done = await run(armed ? 'turn buying help off' : 'turn buying help on',
      () => setTrackerArm(tracker.id, !armed, Math.max(1, parseInt(quantity) || 1)))
    if (done) await onChanged()
  }

  return (
    <Tool icon={<ShoppingBag className="w-4 h-4 text-warning" />} title="Buying help">
      <p className="text-text-muted text-sm mb-3 max-w-prose">
        When the price reaches your target, your alert links to a page that takes you to Amazon to buy it yourself,
        then asks what you paid. Only a New price at amazon.com does this.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        {!armed && (
          <label className="text-sm flex items-center gap-2 text-text-muted">
            Quantity
            <input
              type="number"
              min={1}
              value={quantity}
              onChange={e => setQuantity(e.target.value)}
              className="w-20 bg-bg border border-border rounded-lg px-2 py-1 text-sm text-text focus:outline-none focus:border-primary"
            />
          </label>
        )}
        <button onClick={toggle} disabled={busy} aria-label={armed ? 'Stop buying help' : undefined} className={PLAIN}>
          {armed ? 'Stop' : 'Help me buy at this price'}
        </button>
      </div>
      {error && <Problem>{error}</Problem>}
    </Tool>
  )
}

function Downloads({ tracker }: Pick<Props, 'tracker'>) {
  const [running, setRunning] = useState(false)
  const [failed, setFailed] = useState(false)

  const download = async (format: 'csv' | 'json') => {
    setRunning(true)
    setFailed(false)
    try {
      await downloadPriceHistory(tracker.id, format)
    } catch (err) {
      // On its way to the sign-in page: no failure to show meanwhile.
      if (err instanceof SessionExpiredError) return
      console.error('tracker detail: export failed', {
        trackerId: tracker.id,
        format,
        error: err instanceof Error ? err.message : String(err),
      })
      setFailed(true)
    } finally {
      setRunning(false)
    }
  }

  return (
    <Tool icon={<Download className="w-4 h-4 text-text-muted" />} title="Download the price history">
      {/* Fetched, not plain links: an expired session renews first. */}
      <div className="flex flex-wrap gap-2">
        {(['csv', 'json'] as const).map(format => (
          <button
            key={format}
            onClick={() => download(format)}
            disabled={running}
            title={`Download the full price history as ${format.toUpperCase()}`}
            className={PLAIN}
          >
            {format.toUpperCase()}
          </button>
        ))}
      </div>
      {failed && <Problem>Couldn't download the price history. Please try again.</Problem>}
    </Tool>
  )
}

function PauseAndDelete({ tracker, onChanged, onDeleted }: Pick<Props, 'tracker' | 'onChanged' | 'onDeleted'>) {
  const { busy, error, run } = useChange(tracker.id)
  // Pause from any live state (an all-dormant tracker shows as 'error' and
  // must still be pausable); Resume only from a manual pause or purchase.
  const stopped = tracker.status === 'paused' || tracker.status === 'purchased'

  const toggle = async () => {
    const done = await run(stopped ? 'resume this item' : 'pause this item',
      () => updateTracker(tracker.id, { status: stopped ? 'active' : 'paused' }))
    if (done) await onChanged()
  }
  const remove = async () => {
    if (!confirm('Delete this item and all its price history?')) return
    if (await run('delete this item', () => deleteTracker(tracker.id))) onDeleted()
  }

  return (
    <Tool icon={<Pause className="w-4 h-4 text-text-muted" />} title="Stop checking">
      <div className="flex flex-wrap gap-2">
        <button onClick={toggle} disabled={busy} className={PLAIN}>
          {stopped ? <><Play className="w-4 h-4" /> Resume</> : <><Pause className="w-4 h-4" /> Pause</>}
        </button>
        <button
          onClick={remove}
          disabled={busy}
          className="flex items-center gap-2 px-4 py-2 bg-danger/10 text-danger hover:bg-danger/20 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
        >
          <Trash2 className="w-4 h-4" /> Delete
        </button>
      </div>
      {error && <Problem>{error}</Problem>}
    </Tool>
  )
}
