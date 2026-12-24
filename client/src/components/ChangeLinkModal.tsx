import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { changeLink, checkNewLink } from '../api'
import type { HttpError } from '../api'
import { CONDITION_LABELS, priceLabel } from '../lib/condition'
import { errorText } from '../lib/error-text'
import { localizeTimes } from '../lib/local-time'
import { formatMoney, sellerCurrency } from '../lib/money'
import type { LinkChange, LinkCheck, NewLink, Tracker, TrackerUrl, TrackerUrlCondition } from '../types'

interface Props {
  tracker: Tracker
  /** The store whose link is changed. */
  store: TrackerUrl
  /** The link it had before, to change back to: checked as soon as this opens. */
  back?: NewLink
  onClose: () => void
  onChanged: (change: Extract<LinkChange, { changed: true }>, turnedOn: boolean) => void
}

function host(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url }
}

const field = 'block w-full mt-1 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text focus:outline-none focus:border-primary'
const primary = 'px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50 no-underline'
const secondary = 'px-4 py-2 bg-surface-hover text-text-muted hover:text-text rounded-lg text-sm font-medium transition-colors disabled:opacity-50'

function Side({ title, name, price, at }: { title: string; name: string; price: string; at: string }) {
  return (
    <section aria-label={title} className="bg-bg border border-border rounded-lg p-3 min-w-0">
      <h3 className="text-xs text-text-muted mb-1">{title}</h3>
      <p className="text-sm font-medium text-text break-words">{name}</p>
      <p className="text-lg font-bold text-text mt-1 break-words">{price}</p>
      <p className="text-xs text-text-muted break-words">{at}</p>
    </section>
  )
}

/**
 * Paste a new link for a store: the server reads it, the owner compares the
 * two pages and says whether it is the same product, and only then is the
 * link changed. The rules are the server's (server/src/db/link-change.ts).
 */
export function ChangeLinkModal({ tracker, store, back: before, onClose, onChanged }: Props) {
  const [url, setUrl] = useState(before?.url ?? '')
  const [condition, setCondition] = useState<TrackerUrlCondition>(before?.condition ?? store.condition)
  // What was read, and for which link and label.
  const [checked, setChecked] = useState<{ link: NewLink; check: LinkCheck } | null>(null)
  const [different, setDifferent] = useState(false)
  // The page wasn't what the owner had confirmed: they are asked again.
  const [again, setAgain] = useState(false)
  const [busy, setBusy] = useState<null | 'checking' | 'changing'>(null)
  const [error, setError] = useState<{ text: string; otherItem: boolean } | null>(null)

  // While the link is being changed, stay open: closing would hide whether it worked.
  const changing = busy === 'changing'
  useEffect(() => {
    if (changing) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, changing])

  const fail = useCallback((what: string, err: unknown) => {
    const reason = errorText(err)
    if (reason === null) return
    console.error('change link: failed', { trackerId: tracker.id, trackerUrlId: store.id, what, error: reason })
    setError({ text: localizeTimes(reason), otherItem: (err as HttpError).code === 'other_currency' })
  }, [tracker.id, store.id])

  const read = useCallback(async (link: NewLink) => {
    setBusy('checking')
    setError(null)
    setAgain(false)
    try {
      setChecked({ link, check: await checkNewLink(tracker.id, store.id, link) })
    } catch (err) {
      fail('check', err)
    } finally {
      setBusy(null)
    }
  }, [tracker.id, store.id, fail])

  const check = (e: FormEvent) => {
    e.preventDefault()
    const link = { url: url.trim(), condition }
    if (!busy && link.url) read(link)
  }

  // Once, also where React runs effects twice.
  const started = useRef(false)
  useEffect(() => {
    if (!before || started.current) return
    started.current = true
    read(before)
  }, [before, read])

  // The button that was pressed is gone or was switched off: go on at what is shown now.
  const shown = useRef<HTMLDivElement>(null)
  const linkField = useRef<HTMLInputElement>(null)
  useEffect(() => { (shown.current ?? linkField.current)?.focus() }, [checked, different, error])

  const confirm = async () => {
    if (busy || !checked) return
    setBusy('changing')
    setError(null)
    setAgain(false)
    try {
      const result = await changeLink(tracker.id, store.id, checked.link, checked.check.reading)
      if (result.changed) {
        onChanged(result, checked.check.turns_on)
        return
      }
      setChecked({ link: checked.link, check: result.check })
      setAgain(true)
    } catch (err) {
      fail('change', err)
    } finally {
      setBusy(null)
    }
  }

  const back = () => {
    setChecked(null)
    setDifferent(false)
    setAgain(false)
    setError(null)
  }

  const newItem = (link: string, name?: string | null) =>
    `/add?${new URLSearchParams({ url: link, ...(name ? { name } : {}) })}`
  const withLabel = (price: string, label: TrackerUrlCondition) => [price, priceLabel(label)].filter(Boolean).join(', ')
  const reading = checked?.check.reading

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-link-title"
        className="bg-surface border border-border rounded-xl p-4 sm:p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto"
      >
        <h2 id="change-link-title" className="text-xl font-bold text-text mb-3">Change the link</h2>

        {!checked ? (
          <form id="change-link" onSubmit={check}>
            <p className="text-sm text-text-muted mb-4">
              We read the new page first and show it to you. Until you confirm, the link to {host(store.url)} stays as it is.
            </p>
            <label className="block text-xs text-text-muted mb-3">
              New link
              <input
                type="url"
                ref={linkField}
                required
                value={url}
                onChange={e => setUrl(e.target.value)}
                placeholder="https://www.retailer.com/product/..."
                className={field}
              />
            </label>
            <label className="block text-xs text-text-muted mb-4">
              Condition
              <select value={condition} onChange={e => setCondition(e.target.value as TrackerUrlCondition)} className={field}>
                {(Object.keys(CONDITION_LABELS) as TrackerUrlCondition[]).map(c => (
                  <option key={c} value={c}>{CONDITION_LABELS[c]}</option>
                ))}
              </select>
            </label>
          </form>
        ) : different ? (
          <div ref={shown} tabIndex={-1} className="focus:outline-none">
            <p className="text-sm text-text mb-4">
              Then this item stays as it is. You can track the other product as a new item, with its own price history and target.
            </p>
          </div>
        ) : (
          <div ref={shown} tabIndex={-1} className="focus:outline-none">
            {again && (
              <p role="alert" className="text-sm text-warning mb-3">
                The page has changed since you looked, so nothing was changed yet. Please compare again.
              </p>
            )}
            {reading ? (
              <div className="grid grid-cols-2 gap-3 mb-4">
                <Side
                  title="Now"
                  name={tracker.name}
                  price={withLabel(store.last_price === null ? 'No price yet' : formatMoney(store.last_price, sellerCurrency(store)), store.condition)}
                  at={host(store.url)}
                />
                <Side
                  title="New link"
                  name={reading.name ?? "We couldn't read this page's name."}
                  price={withLabel(reading.price === null ? 'Out of stock' : formatMoney(reading.price, reading.currency), checked.link.condition)}
                  at={host(reading.url)}
                />
              </div>
            ) : checked.check.goes_back ? (
              <p className="text-sm text-text mb-4">
                We can't read {host(checked.link.url)} right away. It takes its place again now, and its price follows with its next check.
              </p>
            ) : (
              <p className="text-sm text-text mb-4">
                We can't read {host(checked.link.url)} right away, so open the link yourself to compare it with {tracker.name}.
                The new link is added next to the old one, and the old one stays until you remove it. Its prices stop counting then.
              </p>
            )}
            <div className="text-sm text-text-muted space-y-2 mb-4 empty:hidden">
              {checked.check.at_target && (
                <p className="font-medium text-text">This is already at or below your target. You won't get an alert for this price.</p>
              )}
              {checked.check.turns_on && (
                <p>No other store here is marked New, so refurbished, open-box and warehouse prices will count for this item.</p>
              )}
              {!checked.check.counts && (
                <p>This item only counts new prices, so this store's price won't be used.</p>
              )}
              {checked.check.goes_back ? (
                <p>This link was on this item before, so its price history goes back to it. Prices read since then stop counting.</p>
              ) : (
                <>
                  {reading && <p>The price history carries on with the new link.</p>}
                  {checked.check.was_here && <p>This link was on this item before. Its earlier prices count again.</p>}
                </>
              )}
            </div>
            <p className="font-medium text-text mb-3">Is this the same product, in the same size and version?</p>
          </div>
        )}

        {error && (
          <div role="alert" className="text-sm text-danger bg-danger/10 rounded-lg px-3 py-2 mb-3 break-words">
            {before && !checked && url.trim() === before.url && "We couldn't change it back, so the link stays as it is now. "}
            {error.text}
            {error.otherItem && (
              <> <Link to={newItem(checked?.link.url ?? url.trim())} className="underline text-danger">Track it as a new item</Link></>
            )}
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} disabled={changing} className={secondary}>Cancel</button>
          {checked && <button type="button" onClick={back} disabled={changing} className={secondary}>Back</button>}
          {!checked ? (
            <button type="submit" form="change-link" disabled={!url.trim() || busy !== null} className={primary}>
              {busy === 'checking' ? 'Reading the page...' : 'Check this link'}
            </button>
          ) : different ? (
            <Link to={newItem(checked.link.url, reading?.name)} className={primary}>Track it as a new item</Link>
          ) : (
            <>
              <button type="button" onClick={() => { setDifferent(true); setError(null) }} disabled={changing} className={secondary}>
                No, it's different
              </button>
              <button type="button" onClick={confirm} disabled={changing} className={primary}>
                {changing ? 'Changing...' : reading || checked.check.goes_back ? 'Yes, change the link' : 'Yes, add the new link'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
