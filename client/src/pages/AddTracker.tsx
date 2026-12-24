import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Loader2, CheckCircle, ChevronDown, ChevronRight, Info, RotateCw } from 'lucide-react'
import { createTracker, testScrape } from '../api'
import { localizeTimes } from '../lib/local-time'
import { LinkedText } from '../components/SafeLink'
import { currencyFor, currencySymbol, formatMoney } from '../lib/money'
import type { ScrapeResult, TrackerUrlCondition } from '../types'
import useTitle from '../useTitle'
import { errorText } from '../lib/error-text'
import {
  DISCOUNT_OPTIONS,
  discountedPrice,
  intervalError,
  isDetectableUrl,
} from '../lib/add-tracker'

// How long the URL must sit still before detection starts. Long enough that
// typing a URL by hand doesn't fire mid-word; short enough that a paste feels
// instant.
export const DETECT_DEBOUNCE_MS = 500

const detectKey = (url: string, selector: string, condition: TrackerUrlCondition) => `${url}\n${selector}\n${condition}`

const fieldClass =
  'bg-surface border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary'

export default function AddTracker() {
  useTitle('Add Tracker')
  const navigate = useNavigate()
  // Prefill from the share-target flow (phase 2): /add?url=...&name=...
  // Lazy initializers only — the params seed the form, they don't own it.
  const [searchParams] = useSearchParams()
  const [url, setUrl] = useState(() => searchParams.get('url') ?? '')
  const [name, setName] = useState(() => searchParams.get('name') ?? '')
  const [thresholdPrice, setThresholdPrice] = useState('')
  // Which quick-discount chip (percent) produced the current target price.
  // Cleared the moment the user edits the price by hand.
  const [discount, setDiscount] = useState<number | null>(null)
  const [interval, setInterval] = useState('360')
  const [cssSelector, setCssSelector] = useState('')
  const [condition, setCondition] = useState<TrackerUrlCondition>('new')
  const [detecting, setDetecting] = useState(false)
  const [detectResult, setDetectResult] = useState<ScrapeResult | null>(null)
  const [detectError, setDetectError] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [advancedToggled, setAdvancedToggled] = useState(false)
  const [advancedServerError, setAdvancedServerError] = useState(false)

  // Detection bookkeeping (refs: none of it should trigger a render).
  // lastKey: the URL, selector and condition detection last ran for — the "don't fire twice"
  //   guard. requestId: bumped on every invalidation so a late response for an
  //   old URL is ignored. inflight: one scrape promise per distinct key
  //   for the life of the page, so retyping a URL never costs a second call.
  const lastKey = useRef('')
  const requestId = useRef(0)
  const inflight = useRef(new Map<string, Promise<ScrapeResult>>())
  // A name the user typed (or the share flow supplied) always wins over the
  // page's; a name we autofilled may be replaced when the URL changes.
  const nameTouched = useRef(Boolean(searchParams.get('name')))

  const detectedPrice =
    detectResult && !detectResult.outOfStock && detectResult.price != null
      ? detectResult.price
      : null
  // The store's currency: the preview's (the page it read, so a share link
  // counts as where it led), else the link as typed.
  const currency = detectResult?.currency ?? currencyFor(url)

  const intervalErr = intervalError(interval)
  const advancedHasError = Boolean(intervalErr || advancedServerError)
  // Errors are never hidden: an invalid Advanced value forces the section open.
  const advancedOpen = advancedToggled || advancedHasError

  const applyResult = (result: ScrapeResult) => {
    setDetectResult(result)
    // The scrape returns the product's own name (JSON-LD/og:title). Fill it
    // only if the user hasn't typed one.
    if (result.title && !nameTouched.current) {
      setName(result.title)
    }
  }

  // `wanted`: which offer to read on a page that sells the item in several conditions.
  const detect = async (target: string, selector: string, wanted: TrackerUrlCondition) => {
    const key = detectKey(target, selector, wanted)
    const id = ++requestId.current
    lastKey.current = key
    setDetecting(true)
    setDetectResult(null)
    setDetectError('')
    try {
      let promise = inflight.current.get(key)
      if (!promise) {
        promise = testScrape(target, selector || undefined, wanted)
        inflight.current.set(key, promise)
        // A failed scrape isn't cached: "Try again" must really retry.
        promise.catch(() => inflight.current.delete(key))
      }
      const result = await promise
      if (id !== requestId.current) return // URL changed while we waited
      applyResult(result)
    } catch (err) {
      if (id !== requestId.current) return
      setDetectError(errorText(err, 'Could not read this page') ?? '')
    } finally {
      if (id === requestId.current) setDetecting(false)
    }
  }

  // Auto-detect: once the URL has been still for DETECT_DEBOUNCE_MS and looks
  // complete. The selector override is the one from the render that changed the
  // URL; changing it later re-detects on blur (see redetect), never per keystroke, because
  // each selector scrape is a full page load on the server. A condition changed
  // before the first detection restarts the wait with it. `detect` is
  // intentionally not a dependency: re-running on its identity would refire.
  useEffect(() => {
    const target = url.trim()
    const selector = cssSelector.trim()
    if (!isDetectableUrl(target) || detectKey(target, selector, condition) === lastKey.current) return
    const timer = setTimeout(() => void detect(target, selector, condition), DETECT_DEBOUNCE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, condition])

  // Whatever we knew about the previous URL/selector is stale: drop the result,
  // the error, any in-flight response, and a price derived from a chip. A URL
  // change also drops a name we autofilled (never one the user typed); a
  // selector change keeps it, since the name comes from the URL.
  const invalidateDetection = (urlChanged: boolean) => {
    requestId.current++
    lastKey.current = ''
    setDetecting(false)
    setDetectResult(null)
    setDetectError('')
    if (discount !== null) {
      setDiscount(null)
      setThresholdPrice('')
    }
    if (urlChanged && !nameTouched.current) setName('')
  }

  const handleUrlChange = (value: string) => {
    setUrl(value)
    // Same URL again (e.g. an edit undone): keep the result.
    if (detectKey(value.trim(), cssSelector.trim(), condition) === lastKey.current) return
    invalidateDetection(true)
  }

  // Re-run detection with a new selector (once the user leaves the field) or a
  // new condition, but only if one already ran for this URL with a different one.
  const redetect = (wanted: TrackerUrlCondition) => {
    const target = url.trim()
    const selector = cssSelector.trim()
    if (lastKey.current === '' || !isDetectableUrl(target)) return
    if (detectKey(target, selector, wanted) === lastKey.current) return
    invalidateDetection(false)
    void detect(target, selector, wanted)
  }

  const handleConditionChange = (wanted: TrackerUrlCondition) => {
    setCondition(wanted)
    redetect(wanted)
  }

  const handleNameChange = (value: string) => {
    nameTouched.current = value !== ''
    setName(value)
  }

  const handleDiscount = (percent: number) => {
    if (detectedPrice == null) return
    const target = discountedPrice(detectedPrice, percent)
    if (target == null) return
    setDiscount(percent)
    setThresholdPrice(target.toFixed(2))
  }

  const handleThresholdChange = (value: string) => {
    setDiscount(null)
    setThresholdPrice(value)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!url || !name) return
    if (intervalErr) {
      setAdvancedToggled(true)
      setError('Fix the highlighted fields under Advanced.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const tracker = await createTracker({
        name,
        url,
        threshold_price: thresholdPrice ? parseFloat(thresholdPrice) : null,
        check_interval_minutes: parseInt(interval),
        css_selector: cssSelector.trim() || null,
        // Sent with the create, not patched after it: the server may record
        // the previewed price (and alert) while creating the tracker.
        condition,
      })
      navigate(`/tracker/${tracker.id}`)
    } catch (err) {
      const message = errorText(err) ?? ''
      // A server-side complaint about a field that lives under Advanced must
      // not stay hidden behind the collapsed section.
      if (/selector|interval/i.test(message)) {
        setAdvancedServerError(true)
        // Stay open after the flag clears (e.g. once the user edits the field).
        setAdvancedToggled(true)
      }
      setError(message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="max-w-2xl mx-auto">
      <h1 className="text-2xl font-bold mb-6">Add Tracker</h1>
      <form onSubmit={handleSubmit} className="space-y-5">
        <div>
          <label htmlFor="add-url" className="block text-sm font-medium text-text-muted mb-1.5">
            Product URL
          </label>
          <input
            id="add-url"
            type="url"
            value={url}
            onChange={e => handleUrlChange(e.target.value)}
            placeholder="https://www.amazon.com/dp/..."
            required
            className={`w-full ${fieldClass}`}
          />
          <div role="status">
            {detecting && (
              <div className="mt-2 flex items-center gap-2 text-sm text-primary bg-primary/10 rounded-lg px-3 py-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                Checking the price…
              </div>
            )}
            {/* In the live region: this note, not a price, is the answer to the check. */}
            {detectResult?.browserBox && (
              <div className="mt-2 flex items-start gap-2 text-sm text-text-muted bg-surface-hover rounded-lg px-3 py-2">
                <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>
                  This store is read by the patient browser, so there's no preview here. Save the
                  tracker: its first check runs later during the patient browser's daytime hours
                  (tomorrow, if it's late). For a price sooner, use Check Now on the tracker.
                </span>
              </div>
            )}
          </div>
          {detectResult && !detectResult.browserBox && (detectResult.outOfStock ? (
            <div className="mt-2 text-sm text-warning bg-warning/10 rounded-lg px-3 py-2">
              Product found but currently out of stock — you can still track it and
              get a back-in-stock alert.
            </div>
          ) : (
            <div className="mt-2 flex items-center gap-2 text-sm text-success bg-success/10 rounded-lg px-3 py-2">
              <CheckCircle className="w-4 h-4" />
              Found: {formatMoney(detectResult.price!, currency)} (via {detectResult.strategy})
            </div>
          ))}
          {detectError && (
            <div
              role="alert"
              className="mt-2 flex items-center justify-between gap-3 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2"
            >
              <span className="break-words min-w-0"><LinkedText text={localizeTimes(detectError)} /></span>
              <button
                type="button"
                onClick={() => void detect(url.trim(), cssSelector.trim(), condition)}
                className="flex shrink-0 items-center gap-1 text-xs font-medium underline hover:no-underline"
              >
                <RotateCw className="w-3 h-3" />
                Try again
              </button>
            </div>
          )}
        </div>

        <div>
          <label htmlFor="add-name" className="block text-sm font-medium text-text-muted mb-1.5">
            Name
            {detecting && !name && (
              <span className="ml-2 inline-flex items-center gap-1 text-xs text-primary font-normal">
                <Loader2 className="w-3 h-3 animate-spin" />
                detecting product…
              </span>
            )}
          </label>
          <input
            id="add-name"
            type="text"
            value={name}
            onChange={e => handleNameChange(e.target.value)}
            placeholder={detecting && !name ? 'Detecting product name…' : 'Sony WH-1000XM5'}
            required
            className={`w-full ${fieldClass}`}
          />
        </div>

        <div>
          <label htmlFor="add-condition" className="block text-sm font-medium text-text-muted mb-1.5">
            Condition <span className="text-text-muted/50">(of this listing)</span>
          </label>
          <select
            id="add-condition"
            value={condition}
            onChange={e => handleConditionChange(e.target.value as TrackerUrlCondition)}
            className={`w-auto max-w-full ${fieldClass} text-text`}
          >
            <option value="new">New</option>
            <option value="warehouse">Warehouse (Amazon Warehouse / used-like-new)</option>
            <option value="refurb">Refurbished</option>
            <option value="open_box">Open Box</option>
          </select>
        </div>

        <div>
          <label htmlFor="add-target" className="block text-sm font-medium text-text-muted mb-1.5">
            Target Price ({currencySymbol(currency)})
          </label>
          <input
            id="add-target"
            type="number"
            value={thresholdPrice}
            onChange={e => handleThresholdChange(e.target.value)}
            placeholder="199.99"
            step="0.01"
            min="0"
            className={`w-full ${fieldClass}`}
          />
          <div role="group" aria-label="Quick discounts" className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-xs text-text-muted">Quick:</span>
            {DISCOUNT_OPTIONS.map(percent => {
              const selected = discount === percent
              return (
                <button
                  key={percent}
                  type="button"
                  onClick={() => handleDiscount(percent)}
                  disabled={detectedPrice == null}
                  aria-pressed={selected}
                  title={detectedPrice == null ? 'Available once a price is detected' : undefined}
                  className={`px-3 py-1 rounded-full text-sm font-medium border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                    selected
                      ? 'bg-primary border-primary text-white'
                      : 'bg-surface border-border text-text-muted hover:text-text hover:border-primary/50'
                  }`}
                >
                  {percent}% off
                </button>
              )
            })}
          </div>
        </div>

        <div>
          <button
            type="button"
            onClick={() => { if (!advancedHasError) setAdvancedToggled(open => !open) }}
            aria-expanded={advancedOpen}
            aria-controls="add-advanced"
            className="flex items-center gap-1 text-sm font-medium text-text-muted hover:text-text"
          >
            {advancedOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            Advanced
          </button>
          {advancedOpen && (
            <div id="add-advanced" className="mt-3 space-y-5">
              <div>
                <label htmlFor="add-interval" className="block text-sm font-medium text-text-muted mb-1.5">
                  Check Interval
                </label>
                <select
                  id="add-interval"
                  value={interval}
                  onChange={e => { setAdvancedServerError(false); setError(''); setInterval(e.target.value) }}
                  aria-invalid={Boolean(intervalErr)}
                  className={`w-full ${fieldClass} text-text`}
                >
                  <option value="30">Every 30 min</option>
                  <option value="60">Every hour</option>
                  <option value="180">Every 3 hours</option>
                  <option value="360">Every 6 hours</option>
                  <option value="720">Every 12 hours</option>
                  <option value="1440">Daily</option>
                </select>
                {intervalErr && <p className="mt-1 text-sm text-danger">{intervalErr}</p>}
              </div>
              <div>
                <label htmlFor="add-selector" className="block text-sm font-medium text-text-muted mb-1.5">
                  CSS Selector <span className="text-text-muted/50">(optional override)</span>
                </label>
                <input
                  id="add-selector"
                  type="text"
                  value={cssSelector}
                  onChange={e => { setError(''); setAdvancedServerError(false); setCssSelector(e.target.value) }}
                  onBlur={() => redetect(condition)}
                  placeholder=".price-current, [data-price]"
                  className={`w-full ${fieldClass}`}
                />
              </div>
            </div>
          )}
        </div>

        {error && (
          <div className="text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{error}</div>
        )}

        <button
          type="submit"
          disabled={saving || !url || !name}
          className="w-full py-3 bg-primary hover:bg-primary-dark text-white rounded-lg font-medium transition-colors disabled:opacity-50"
        >
          {saving ? 'Creating...' : 'Create Tracker'}
        </button>
      </form>
    </div>
  )
}
