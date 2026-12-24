import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import {
  listAdminFeedback, getAdminFeedback, setAdminFeedbackStatus, feedbackAttachmentUrl,
  type AdminFeedbackDetail, type AdminFeedbackList, type FeedbackCounts, type FeedbackStatus,
} from '../api'
import type { HttpError } from '../api'
import { LinkedText, SafeLink } from './SafeLink'

// Everything from users is shown as text: React escapes it, and the only
// links are http(s) ones, through SafeLink.

const STATUS_LABEL: Record<FeedbackStatus, string> = {
  submitted: 'Submitted',
  approved: 'Approved',
  in_progress: 'In progress',
  not_planned: 'Not planned',
  fixed: 'Fixed',
}

const STATUS_CLASS: Record<FeedbackStatus, string> = {
  submitted: 'text-warning bg-warning/10',
  approved: 'text-primary bg-primary/10',
  in_progress: 'text-warning bg-warning/10',
  not_planned: 'text-text-muted bg-surface-hover',
  fixed: 'text-success bg-success/10',
}

const FILTERS: FeedbackStatus[] = ['submitted', 'approved', 'in_progress', 'not_planned', 'fixed']
const NOTE_MAX = 1000

/** The button for a move, by where the item is now and where it would go. */
function moveLabel(from: FeedbackStatus, to: FeedbackStatus): string {
  if (to === 'approved') return from === 'in_progress' ? 'Back to Approved' : 'Approve'
  if (to === 'in_progress') return 'In progress'
  if (to === 'fixed') return 'Mark fixed'
  return STATUS_LABEL[to]
}

function formatDate(s: string): string {
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString()
}

function StatusPill({ status }: { status: FeedbackStatus }) {
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_CLASS[status] ?? STATUS_CLASS.submitted}`}>
      {STATUS_LABEL[status] ?? status}
    </span>
  )
}

interface Props {
  /** The item open in the detail view, from the URL. */
  selectedId: number | null
  onSelect: (id: number | null) => void
  /** Told the per-status counts after every load, for the tab badge. */
  onCounts: (counts: FeedbackCounts) => void
}

export default function FeedbackInbox({ selectedId, onSelect, onCounts }: Props) {
  const [filter, setFilter] = useState<FeedbackStatus | null>(null)
  const [list, setList] = useState<AdminFeedbackList | null>(null)
  // The filter `list` was loaded for: while it differs from `filter`, the new list is loading.
  const [loadedFilter, setLoadedFilter] = useState<FeedbackStatus | null>(null)
  const [listFailed, setListFailed] = useState(false)

  // Only the newest request may update the screen: a slow answer for an
  // earlier filter must not overwrite the list of the current one.
  const latest = useRef(0)
  // False once the inbox is gone: a request still in flight must not update
  // this component's state (it may still report counts to the parent). Separate from `latest`, which a later loadList call would count back up.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // State is set only once the list arrives (or fails), never as the load starts.
  const loadList = useCallback((): Promise<void> => {
    const mine = ++latest.current
    return listAdminFeedback({ status: filter ?? undefined })
      .then(data => {
        if (mine !== latest.current) return
        // The counts go up even after unmount: the Admin page is still there and
        // its badge wants them (e.g. a move's reload that outlives a tab switch).
        onCounts(data.counts)
        if (!mounted.current) return
        setList(data)
        setLoadedFilter(filter)
        setListFailed(false)
      })
      .catch(err => {
        console.error('Failed to load feedback inbox', err)
        if (mounted.current && mine === latest.current) setListFailed(true)
      })
  }, [filter, onCounts])

  // On a filter change the chips stay usable and the list shows as loading until the new one arrives.
  useEffect(() => {
    void loadList()
  }, [loadList])

  if (selectedId !== null) {
    return <FeedbackDetail id={selectedId} onBack={() => onSelect(null)} onChanged={loadList} />
  }

  if (listFailed) {
    return (
      <div className="bg-surface border border-border rounded-xl p-8 text-center text-text-muted">
        Something went wrong loading feedback.{' '}
        <button onClick={() => { setListFailed(false); setList(null); void loadList() }} className="text-primary hover:underline">Try again</button>
      </div>
    )
  }
  if (list === null) {
    return <div className="flex items-center justify-center h-32 text-text-muted">Loading...</div>
  }

  const chip = (active: boolean) =>
    `px-3 py-1.5 text-xs font-medium rounded-full border transition-colors cursor-pointer ${
      active ? 'bg-primary text-white border-primary' : 'border-border text-text-muted hover:text-text hover:bg-surface-hover'
    }`
  const all = FILTERS.reduce((n, s) => n + list.counts[s], 0)
  const listLoading = loadedFilter !== filter

  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-4" role="group" aria-label="Filter by status">
        <button onClick={() => setFilter(null)} className={chip(filter === null)} aria-pressed={filter === null}>All ({all})</button>
        {FILTERS.map(s => (
          <button key={s} onClick={() => setFilter(s)} className={chip(filter === s)} aria-pressed={filter === s}>
            {STATUS_LABEL[s]} ({list.counts[s]})
          </button>
        ))}
      </div>

      {listLoading ? (
        <div aria-busy="true" className="px-4 py-8 text-center text-text-muted opacity-70">Loading...</div>
      ) : list.items.length === 0 ? (
        <div className="bg-surface border border-border rounded-xl px-4 py-8 text-center text-text-muted">
          {filter ? `No ${STATUS_LABEL[filter].toLowerCase()} feedback.` : 'No feedback yet.'}
        </div>
      ) : (
        <ul className="bg-surface border border-border rounded-xl overflow-hidden">
          {list.items.map(item => (
            <li key={item.id} className="border-b border-border last:border-0" data-testid="inbox-item">
              <button onClick={() => onSelect(item.id)} className="w-full text-left px-4 py-3 hover:bg-surface-hover transition-colors cursor-pointer">
                <div className="flex flex-wrap items-center gap-2 mb-1 text-xs text-text-muted">
                  <span className="font-medium text-text">#{item.id}</span>
                  <StatusPill status={item.status} />
                  <span>{formatDate(item.created_at)}</span>
                  <span>{item.submitter}</span>
                  {item.page_path && <span className="truncate max-w-[14rem]">on {item.page_path}</span>}
                </div>
                <p className="text-sm text-text break-words">{item.preview}</p>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!listLoading && list.total > list.items.length && (
        <p className="mt-2 text-xs text-text-muted">Showing the newest {list.items.length} of {list.total}.</p>
      )}
    </div>
  )
}

function FeedbackDetail({ id, onBack, onChanged }: { id: number; onBack: () => void; onChanged: () => Promise<void> }) {
  const [item, setItem] = useState<AdminFeedbackDetail | null>(null)
  const [failed, setFailed] = useState<'missing' | 'error' | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  // Bumped by "Try again".
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setItem(null)
    setFailed(null)
    setNote('')
    setMoveError(null)
    getAdminFeedback(id)
      .then(d => { if (!cancelled) setItem(d) })
      .catch(err => {
        console.error('Failed to load feedback item', err)
        if (!cancelled) setFailed((err as HttpError).status === 404 ? 'missing' : 'error')
      })
    return () => { cancelled = true }
  }, [id, attempt])

  const move = async (to: FeedbackStatus) => {
    if (!item || busy) return
    // The one move with no way back, and the sender sees it.
    if (to === 'fixed' && !confirm(`Mark #${item.id} fixed? This can't be undone, and the sender will see it.`)) return
    setBusy(true)
    setMoveError(null)
    try {
      const updated = await setAdminFeedbackStatus(item.id, to, note.trim() || undefined)
      setItem(updated)
      setNote('')
      await onChanged()
    } catch (err) {
      console.error('Failed to change feedback status', err)
      setMoveError('That change could not be made. The item may have changed; it has been reloaded.')
      // Show what the server has now: the item may have moved on since it was opened.
      try {
        setItem(await getAdminFeedback(item.id))
      } catch (reloadErr) {
        console.error('Failed to reload feedback item after a refused change', reloadErr)
        setMoveError('That change could not be made, and the item could not be reloaded. Refresh the page.')
      }
    } finally {
      setBusy(false)
    }
  }

  const back = (
    <button onClick={onBack} className="flex items-center gap-1.5 text-sm text-text-muted hover:text-text mb-4 cursor-pointer">
      <ArrowLeft className="w-4 h-4" /> All feedback
    </button>
  )

  if (failed) {
    return (
      <div>
        {back}
        <div className="bg-surface border border-border rounded-xl p-8 text-center text-text-muted">
          {failed === 'missing' ? 'That feedback no longer exists.' : (
            <>
              Something went wrong loading this feedback.{' '}
              <button onClick={() => setAttempt(n => n + 1)} className="text-primary hover:underline">Try again</button>
            </>
          )}
        </div>
      </div>
    )
  }
  if (item === null) {
    return <div>{back}<div className="flex items-center justify-center h-32 text-text-muted">Loading...</div></div>
  }

  return (
    <div>
      {back}
      <div className="bg-surface border border-border rounded-xl p-4" data-testid="inbox-detail">
        <div className="flex flex-wrap items-center gap-2 mb-3 text-xs text-text-muted">
          <span className="font-medium text-text">#{item.id}</span>
          <StatusPill status={item.status} />
          <span>{formatDate(item.created_at)}</span>
          <span>{item.submitter}</span>
          {item.page_path && <span className="truncate max-w-[16rem]">on {item.page_path}</span>}
          {item.fixed_in && <span>in {item.fixed_in}</span>}
        </div>

        <p className="text-sm text-text whitespace-pre-wrap break-words">
          <LinkedText text={item.message} />
        </p>
        {item.links.length > 0 && (
          <ul className="mt-2 space-y-0.5 text-sm">
            {item.links.map((l, i) => <li key={i}><SafeLink href={l} /></li>)}
          </ul>
        )}
        {item.attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 mt-3">
            {item.attachments.map(a => (
              <a key={a.file_id} href={feedbackAttachmentUrl(a.file_id)} target="_blank" rel="noopener noreferrer">
                <img
                  src={feedbackAttachmentUrl(a.file_id)}
                  alt={`Screenshot for feedback #${item.id}`}
                  width={a.width}
                  height={a.height}
                  loading="lazy"
                  className="h-24 w-auto rounded-lg border border-border object-cover"
                />
              </a>
            ))}
          </div>
        )}
        {item.admin_note && (
          <div className="mt-3 text-sm bg-bg rounded-lg px-3 py-2">
            <span className="text-xs text-text-muted block mb-0.5">Note shown to the sender</span>
            <span className="whitespace-pre-wrap break-words"><LinkedText text={item.admin_note} /></span>
          </div>
        )}

        {item.allowed.length > 0 && (
          <div className="mt-4 pt-4 border-t border-border">
            <label htmlFor="feedback-note" className="text-xs text-text-muted block mb-1">Note for the sender (optional)</label>
            <textarea
              id="feedback-note"
              value={note}
              onChange={e => setNote(e.target.value)}
              maxLength={NOTE_MAX}
              rows={2}
              className="w-full bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text focus:outline-none focus:ring-2 focus:ring-primary/50"
            />
            <div className="flex flex-wrap gap-2 mt-2">
              {item.allowed.map(to => (
                <button
                  key={to}
                  onClick={() => move(to)}
                  disabled={busy}
                  className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                    to === 'not_planned'
                      ? 'border border-border text-text-muted hover:text-text hover:bg-surface-hover'
                      : 'bg-primary hover:bg-primary-dark text-white'
                  }`}
                >
                  {moveLabel(item.status, to)}
                </button>
              ))}
            </div>
          </div>
        )}
        {/* Outside the moves block: a refused move can reload an item with no moves left. */}
        {moveError && <p role="alert" className="mt-3 text-sm text-danger">{moveError}</p>}

        {item.events.length > 0 && (
          <div className="mt-4 pt-4 border-t border-border">
            <h3 className="text-xs font-medium text-text-muted mb-1">History</h3>
            <ul className="space-y-0.5 text-xs text-text-muted">
              {item.events.map(e => (
                <li key={e.id}>
                  {formatDate(e.at)}: {e.actor}{' '}
                  {e.from_status ? `moved it from ${STATUS_LABEL[e.from_status] ?? e.from_status} to ${STATUS_LABEL[e.to_status] ?? e.to_status}` : `sent it (${STATUS_LABEL[e.to_status] ?? e.to_status})`}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
