import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom'
import { ArrowLeft, Bell, ExternalLink, RefreshCw, Play, Pencil, Plus, Link2, X, Store, Users, TrendingDown, Trash2, Zap, ShoppingBag } from 'lucide-react'
import {
  getTracker, getPriceHistory, checkTracker, updateTracker,
  getTrackerStats, getNotificationHistory,
  getTrackerUrls, addTrackerUrl, deleteTrackerUrl, updateTrackerUrlCondition, getOverlap,
  setTrackerWishlist,
  listPurchases, createPurchase,
  getTrackerPublicSlug,
} from '../api'
import type { HttpError, NotificationHistoryRow } from '../api'
import { currencyFor, formatMoney, sellerCurrency } from '../lib/money'
import type { NewLink, StoreChecks, Tracker, TrackerUrl, TrackerUrlCondition, PriceRecord, Overlap, Purchase } from '../types'
import { AlertList } from '../components/AlertList'
import { AlertSetupCard } from '../components/AlertSetupCard'
import { ItemTags } from '../components/ItemTags'
import { MoreTools } from '../components/MoreTools'
import { PriceFacts } from '../components/PriceFacts'
import { TargetSettings } from '../components/TargetSettings'
import { ChangeLinkModal } from '../components/ChangeLinkModal'
import { WhatCounts } from '../components/WhatCounts'
import { CONDITION_CHOICES, CONDITION_LABELS, conditionCounts, noNewPriceReason, noPriceTitle, priceLabel } from '../lib/condition'
import { doorbusterState } from '../lib/doorbuster'
import { useAlertSetup } from '../lib/use-alert-setup'
import { DELETE_FAILED, useDeleteItem } from '../lib/use-delete-item'
import { usePriceStats } from '../lib/use-price-stats'
import PurchaseModal from '../components/PurchaseModal'
import PurchasedBanner from '../components/PurchasedBanner'

const CONDITION_OPTIONS = (Object.keys(CONDITION_LABELS) as TrackerUrlCondition[])
  .map(value => ({ value, label: CONDITION_LABELS[value] }))

function conditionBadgeClass(c: TrackerUrlCondition): string {
  if (c === 'warehouse') return 'bg-warning/15 text-warning'
  if (c === 'refurb') return 'bg-primary/15 text-primary'
  if (c === 'open_box') return 'bg-success/15 text-success'
  return ''
}

import ProductPicture from '../components/ProductPicture'
import StatusBadge from '../components/StatusBadge'
import { AIInsightsCard } from '../components/AIInsightsCard'
import useTitle from '../useTitle'
import { FAILURE_KIND_LABELS } from '../lib/failure-kind'
import { problemActions, problemText, storesProblemText } from '../lib/problem'
import type { ProblemAction } from '../lib/problem'
import { ProblemNotice } from '../components/ProblemNotice'
import { localizeTimes } from '../lib/local-time'
import { SafeLink, LinkedText } from '../components/SafeLink'
import { LoadFailed } from '../components/LoadFailed'
import { errorText } from '../lib/error-text'

// PriceChart pulls in recharts (~180 KB). Lazy load it so the initial
// TrackerDetail render can paint everything else while recharts streams
// in. The chart area shows a brief loading state during that window.
const PriceChart = lazy(() => import('../components/PriceChart'))

const CHART_RANGES = [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
  { value: '365d', label: '1 year' },
  { value: 'all', label: 'All' },
]

/**
 * A page for each item, so nothing typed, opened or under way at one turns up
 * at the next. Kept from item to item: the chart's range, and what is known
 * about the user's alerts, which needs no second reading.
 */
export default function TrackerDetail() {
  const { id } = useParams<{ id: string }>()
  const [range, setRange] = useState('30d')
  const [hasItem, setHasItem] = useState(false)
  const alertSetup = useAlertSetup(hasItem)
  return (
    <ItemPage
      key={id}
      trackerId={Number(id)}
      range={range}
      setRange={setRange}
      alertSetup={alertSetup}
      onLoaded={() => setHasItem(true)}
    />
  )
}

interface ItemPageProps {
  trackerId: number
  range: string
  setRange: (range: string) => void
  alertSetup: ReturnType<typeof useAlertSetup>
  onLoaded: () => void
}

function ItemPage({ trackerId, range, setRange, alertSetup, onLoaded }: ItemPageProps) {
  const navigate = useNavigate()
  // Set by the share-target flow when a shared link matched this tracker.
  const sharedDuplicate = !!(useLocation().state as { sharedDuplicate?: boolean } | null)?.sharedDuplicate
  const [tracker, setTracker] = useState<Tracker | null>(null)
  const [sellers, setSellers] = useState<TrackerUrl[]>([])
  const [newSellerUrl, setNewSellerUrl] = useState('')
  const [newSellerCondition, setNewSellerCondition] = useState<TrackerUrlCondition>('new')
  const [addingSellerBusy, setAddingSellerBusy] = useState(false)
  const newStore = useRef<HTMLInputElement>(null)
  const [sellerError, setSellerError] = useState<string | null>(null)
  // Relabelling the last new store turned "count every condition" on.
  const [turnedOn, setTurnedOn] = useState(false)
  // The chart's readings, and what they are for; its own load, so a slow or
  // failed one never holds up or hides the rest.
  const [chart, setChart] = useState<{ range: string; prices: PriceRecord[] } | null>(null)
  const [chartError, setChartError] = useState<string | null>(null)
  // The store whose link is being changed, and the last change made here.
  const [linkOf, setLinkOf] = useState<TrackerUrl | null>(null)
  const [linkBack, setLinkBack] = useState<NewLink | undefined>()
  const [linkChanged, setLinkChanged] = useState<{ old: NewLink; storeId?: number; added: boolean } | null>(null)
  const [allTimeLow, setAllTimeLow] = useState<{ price: number; at: string } | null>(null)
  const [alerts, setAlerts] = useState<NotificationHistoryRow[]>([])
  const [loading, setLoading] = useState(true)
  // The last check asked for here: which stores were failing before it, and
  // how it went at each.
  const [check, setCheck] = useState<{ state: 'running' | 'failed' | 'done'; stores: StoreChecks; failing: number[] } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [missing, setMissing] = useState(false)
  // A change in the top card that didn't go through.
  const [actionError, setActionError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [editName, setEditName] = useState('')
  const [editInterval, setEditInterval] = useState('')
  const [overlap, setOverlap] = useState<Overlap | null>(null)
  const [publicSlug, setPublicSlug] = useState<string | null>(null)
  const [toolsOpen, setToolsOpen] = useState(false)
  // Purchase tracking state. `purchases` is filtered client-side from the
  // user's full purchase list — keeps things simple while volume is low.
  const [showPurchaseModal, setShowPurchaseModal] = useState(false)
  const [purchases, setPurchases] = useState<Purchase[]>([])
  const [purchasesError, setPurchasesError] = useState<string | null>(null)

  const checking = check?.state === 'running'
  const checkFailed = check?.state === 'failed'
  useTitle(tracker?.name || 'Item')
  const priceStats = usePriceStats(tracker)
  // How a check went is news until the item is paused or resumed.
  const paused = tracker?.status === 'paused'
  useEffect(() => setCheck(c => c?.state === 'running' ? c : null), [paused])

  // The page was left. A check or a save that finishes now has nothing to
  // read again, and nowhere to lead.
  const left = useRef(false)
  useEffect(() => {
    left.current = false
    return () => { left.current = true }
  }, [])
  const { deleting, failed: deleteFailed, remove } = useDeleteItem(tracker, 'tracker detail', () => { if (!left.current) navigate('/') })
  // Only the newest load may answer.
  const latest = useRef(0)
  // The range chosen now: it may have changed since a check or a save was started.
  const rangeNow = useRef(range)
  // Counts the tag changes made here: a load that began before one has older tags.
  const tagChanges = useRef(0)
  const load = async () => {
    if (left.current) return
    const mine = ++latest.current
    const tagsThen = tagChanges.current
    let boughtError: string | null = null
    try {
      const [t, stats, notifs, sellerRows, overlapData, purchaseList] = await Promise.all([
        getTracker(trackerId),
        getTrackerStats(),
        getNotificationHistory(trackerId, 10),
        getTrackerUrls(trackerId),
        getOverlap(trackerId),
        // Filter to this tracker's purchases client-side. The server returns
        // the authed user's whole purchase list, newest first; volume is
        // expected to stay low enough that a 200-row fetch is acceptable.
        // Without them the page still works, with a note.
        listPurchases({ limit: 200 }).catch(err => {
          boughtError = errorText(err)
          return null
        }),
      ])
      if (mine !== latest.current) return
      const keepTags = tagsThen !== tagChanges.current
      setTracker(prev => (keepTags && prev ? { ...t, tags: prev.tags } : t))
      setAlerts(notifs)
      setSellers(sellerRows)
      setOverlap(overlapData)
      setPurchases(before => (purchaseList?.purchases ?? before).filter(pp => pp.tracker_id === trackerId))
      setPurchasesError(boughtError)
      const stat = stats[trackerId]
      if (stat?.min_price != null && stat?.min_price_at != null) {
        setAllTimeLow({ price: stat.min_price, at: stat.min_price_at })
      } else {
        setAllTimeLow(null)
      }
      setLoadError(null)
      setMissing(false)
      setLoading(false)
      onLoaded()
    } catch (err) {
      const message = errorText(err)
      if (mine !== latest.current) return
      // On its way to the sign-in page: stay as it is.
      if (message === null) return
      console.error('tracker detail: load failed', { trackerId, error: message })
      if ((err as HttpError).status === 404) setMissing(true)
      else setLoadError(message)
      setLoading(false)
    }
  }

  const latestChart = useRef(0)
  const loadChart = async () => {
    const range = rangeNow.current
    const mine = ++latestChart.current
    try {
      const prices = await getPriceHistory(trackerId, range === 'all' ? undefined : range)
      if (mine !== latestChart.current) return
      setChart({ range, prices })
      setChartError(null)
    } catch (err) {
      const message = errorText(err)
      if (message !== null) console.error('tracker detail: chart load failed', { trackerId, range, error: message })
      if (mine === latestChart.current) setChartError(message)
    }
  }

  /** After something changed: the whole page. */
  const reload = async () => {
    if (left.current) return
    // Where the alert rules stand can change while the price stays the same.
    // Not waited for: a slow one must not hold up what the check found.
    void priceStats.reload()
    await Promise.all([load(), loadChart()])
  }

  const closeLink = useCallback(() => { setLinkOf(null); setLinkBack(undefined) }, [])

  /** After what counts changed: the usual and lowest prices too, even when the price is the same. */
  const reloadCounted = async (justTurnedOn: boolean) => {
    setTurnedOn(justTurnedOn)
    await reload()
  }

  /** Make a change; a failure is logged and shown, and answers false. */
  const change = async (what: string, call: () => Promise<unknown>): Promise<boolean> => {
    setActionError(null)
    try {
      await call()
      return true
    } catch (err) {
      const reason = errorText(err)
      if (reason !== null) {
        console.error('tracker detail: change failed', { trackerId, what, error: reason })
        setActionError(`Couldn't ${what}. ${reason}`)
      }
      return false
    }
  }

  /** A change to a store that didn't go through: also logged, for when the page was left meanwhile. */
  const storeFailed = (what: string, err: unknown) => {
    const reason = errorText(err)
    if (reason !== null) console.error('tracker detail: change failed', { trackerId, what, error: reason })
    setSellerError(reason)
  }

  const handleAddSeller = async () => {
    setSellerError(null)
    const trimmed = newSellerUrl.trim()
    if (!trimmed) return
    setAddingSellerBusy(true)
    try {
      const updated = await addTrackerUrl(trackerId, trimmed, newSellerCondition)
      setSellers(updated)
      setNewSellerUrl('')
      setNewSellerCondition('new')
      // Reload to pick up the freshly-scraped price on the tracker card
      await reload()
    } catch (err) {
      storeFailed('add a store', err)
    } finally {
      setAddingSellerBusy(false)
    }
  }

  const handleChangeSellerCondition = async (sellerId: number, c: TrackerUrlCondition) => {
    setSellerError(null)
    // Optimistic — update local state immediately so the dropdown shows the
    // new value while the PATCH is in flight; revert on failure.
    const before = sellers
    const wasLastNew = !tracker?.count_all_conditions && c !== 'new'
      && sellers.every(s => (s.condition === 'new') === (s.id === sellerId))
    setSellers(sellers.map(s => s.id === sellerId ? { ...s, condition: c } : s))
    try {
      await updateTrackerUrlCondition(trackerId, sellerId, c)
    } catch (err) {
      setSellers(before)
      storeFailed("change a store's condition", err)
      return
    }
    await reloadCounted(wasLastNew)
  }

  const handleDeleteSeller = async (sellerId: number) => {
    if (!confirm("Remove this store? Its past prices are kept, without the store's name, but no longer count towards the item's usual and lowest price. If you changed its link before, that goes for the old link's prices too. If that change was a mistake, change the link back instead.")) return
    setSellerError(null)
    try {
      const updated = await deleteTrackerUrl(trackerId, sellerId)
      setSellers(updated)
      await reload()
    } catch (err) {
      storeFailed('remove a store', err)
    }
  }

  function getHostname(url: string): string {
    try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url }
  }

  function timeAgo(dateStr: string | null): string {
    if (!dateStr) return 'Never'
    const date = new Date(dateStr.includes('Z') ? dateStr : dateStr + 'Z')
    const seconds = Math.floor((Date.now() - date.getTime()) / 1000)
    if (seconds < 60) return 'Just now'
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
    return `${Math.floor(seconds / 86400)}d ago`
  }

  useEffect(() => {
    load()
    return () => { latest.current++ }
  }, [trackerId])
  useEffect(() => {
    rangeNow.current = range
    loadChart()
    return () => { latestChart.current++ }
  }, [trackerId, range])

  // Resolve the public-page slug for this tracker (if it has one).
  // Auto-created at tracker creation when normalized_url is present;
  // missing (404) for trackers with un-normalizable URLs.
  useEffect(() => {
    if (!Number.isFinite(trackerId)) return
    getTrackerPublicSlug(trackerId)
      .then(setPublicSlug)
      .catch(err => {
        console.error('Could not load the public page link', err)
        setPublicSlug(null)
      })
    // A changed link can be another page's.
  }, [trackerId, linkChanged])

  const handleCheck = async () => {
    const failing = sellers.filter(s => !!s.problem || s.status !== 'active' || s.consecutive_failures > 0).map(s => s.id)
    const mine = { state: 'running' as const, stores: {}, failing }
    setCheck(mine)
    const finish = (state: 'failed' | 'done', stores: StoreChecks = {}) =>
      setCheck(c => c === mine ? { state, stores, failing } : c)
    try {
      const { store_checks } = await checkTracker(trackerId)
      await reload()
      finish('done', store_checks)
    } catch (err) {
      // Same as the dashboard card: a check that ran but couldn't scrape
      // still returns OK (store_checks says so), so
      // reaching here means the request itself failed (server error,
      // tracker gone, session expired, network). Say so.
      console.error('tracker detail: check failed', {
        trackerId,
        error: err instanceof Error ? err.message : String(err),
      })
      finish('failed')
    }
  }

  const handleSaveEdit = async () => {
    const saved = await change('save your changes', () => updateTracker(trackerId, {
      name: editName,
      check_interval_minutes: parseInt(editInterval),
    }))
    // Not saved: stay in the form, with what was typed.
    if (!saved) return
    setEditing(false)
    await load()
  }

  const startEdit = () => {
    if (!tracker) return
    setEditName(tracker.name)
    setEditInterval(tracker.check_interval_minutes.toString())
    setActionError(null)
    setEditing(true)
  }

  const backToDashboard = (
    <Link to="/" className="inline-flex items-center gap-1.5 text-text-muted hover:text-text text-sm mb-4 no-underline">
      <ArrowLeft className="w-4 h-4" />
      Back to Dashboard
    </Link>
  )
  if (missing) {
    return (
      <div>
        {backToDashboard}
        <p className="text-center text-text-muted py-12">This item isn't here any more. It may have been deleted.</p>
      </div>
    )
  }
  if (loadError && !tracker) {
    return (
      <div>
        {backToDashboard}
        <LoadFailed what="this item" reason={loadError} onRetry={load} />
      </div>
    )
  }
  if (loading || !tracker) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>
  }
  // The tracker's store says the currency: its key (the page the store
  // actually served, so a share link like amzn.eu/d/... counts as the store
  // it led to), else the link as typed. Each seller, reading and alert goes
  // by its own seller's store when it has one: the page its price was read
  // on (page_key), else its link.
  const currency = currencyFor(tracker.normalized_url ?? tracker.url)
  const sellerCurrencies = new Map(sellers.map(s => [s.url, sellerCurrency(s)]))
  const currencyOfSeller = (url: string) => sellerCurrencies.get(url) ?? currencyFor(url)
  const sellerCurrencyById = (id: number | null) => {
    const seller = id === null ? undefined : sellers.find(s => s.id === id)
    return seller ? sellerCurrency(seller) : currency
  }

  // The tracker's price is in its own currency; a seller in another store's
  // can't be its lowest, and nor can one whose condition doesn't count.
  const counts = (s: TrackerUrl) => conditionCounts(tracker, s.condition)
  const isLowest = (s: TrackerUrl) =>
    counts(s) && tracker.last_price != null && s.last_price != null &&
    sellerCurrency(s) === currency &&
    Math.abs(s.last_price - tracker.last_price) < 0.01
  // The store the shown price is from, where "Go to store" leads.
  const cheapest = sellers.find(isLowest)
  // With no price, the first store that counts. With none, no button: it
  // would lead to a refurbished one, which the page says isn't counted.
  const toStore = cheapest ?? sellers.find(counts)
  const newOnly = sellers.some(s => !counts(s))
  const stopped = tracker.status === 'paused' || tracker.status === 'purchased'
  const doorbuster = doorbusterState(tracker)
  // Only an amazon.com page can become a purchase link (server:
  // maybeArmPurchase). One already armed always shows, so it can be turned off.
  const showArm = !!tracker.buy_armed
    || (sellers.length > 0 ? sellers.map(s => s.url) : [tracker.url]).some(url => /(^|\.)amazon\.com$/i.test(getHostname(url)))
  const prices = chart?.prices ?? null
  // The range asked for hasn't come (yet).
  const stale = chart?.range !== range
  const openTools = () => {
    // Opened first: a closed section is too short to scroll to the top.
    flushSync(() => setToolsOpen(true))
    const tools = document.getElementById('more-tools')
    tools?.querySelector('summary')?.focus({ preventScroll: true })
    tools?.scrollIntoView?.({ behavior: 'smooth' })
  }

  const stopTracking = async () => {
    if (await change('stop tracking this item', () => updateTracker(trackerId, { status: 'paused' }))) await reload()
  }
  const addAnotherStore = () => {
    newStore.current?.focus({ preventScroll: true })
    newStore.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  }
  // Done, and loaded since: else what the page shows is from before the check.
  const checkedNow = check?.state === 'done' && !loadError ? check.stores : null
  /** How the check went at a store. */
  const storeResult = (s: TrackerUrl): string | null =>
    checkFailed ? "Couldn't run the check. Please try again."
      : !checkedNow ? null
        : checkedNow[s.id] === 'read' ? 'We tried just now, and it worked.'
          : checkedNow[s.id] === 'failed' ? `We tried just now, and it ${check?.failing.includes(s.id) ? 'still ' : ''}didn't work.`
            : checkedNow[s.id] === 'asked' ? "We've asked for a check. The result will show here later."
              : checkedNow[s.id] === 'put_off' ? 'This store asked us to slow down, so the check has to wait.'
                : null // not known, or added since
  /** And for the item. */
  const itemResult = (): string | null =>
    sellers.length === 1 ? storeResult(sellers[0])
      : !checkedNow || sellers.length === 0 ? (checkFailed ? "Couldn't run the check. Please try again." : null)
        : sellers.every(s => checkedNow[s.id] === 'read') ? 'We tried just now, and it worked.'
          : !sellers.some(s => checkedNow[s.id]) ? null // nothing below says how it went
            : `${sellers.some(s => checkedNow[s.id] === 'read' || checkedNow[s.id] === 'failed') ? 'We tried just now. ' : ''}How it went is next to each store, below.`
  const itemActions = (kinds: ProblemAction[]) => kinds.map(kind => ({
    link: { kind, label: 'Paste a new link', run: () => setLinkOf(sellers[0]) },
    add: { kind, label: 'Add a store', run: addAnotherStore },
    try: { kind, label: 'Try now', run: handleCheck },
    stop: { kind, label: 'Stop tracking', run: stopTracking },
  }[kind]))
  // With other stores listed, "stop" is taking this one off.
  const storeActions = (s: TrackerUrl, kinds: ProblemAction[]) => kinds.map(kind =>
    kind === 'try' ? { kind, label: 'Try now', run: handleCheck }
      : kind === 'link' ? { kind, label: 'Paste a new link', run: () => setLinkOf(s) }
      : { kind, label: 'Remove this store', run: () => handleDeleteSeller(s.id) })
  const changedStore = linkChanged && sellers.find(s => s.id === linkChanged.storeId)
  const problem = tracker.problem
  // Also when only a store that doesn't count asks for something.
  const needsYou = !!problem?.needs_you || (!!problem && sellers.some(s => s.problem?.needs_you))

  return (
    <div>
      {backToDashboard}

      {loadError && (
        <div className="mb-4">
          <LoadFailed compact what="the latest, so this page may be out of date" reason={loadError} onRetry={load} />
        </div>
      )}

      {purchasesError && (
        <div className="mb-4">
          <LoadFailed compact what="your purchases of this item" reason={purchasesError} onRetry={load} />
        </div>
      )}

      {sharedDuplicate && (
        <div className="bg-primary/10 border border-primary/30 text-primary rounded-lg px-4 py-2 mb-4 text-sm">
          You&apos;re already watching this one: the link you shared is for this item.
        </div>
      )}

      {linkChanged && (
        <div role="status" className="bg-success/10 border border-success/30 text-text rounded-lg px-4 py-3 mb-4 text-sm">
          {linkChanged.added
            ? "The new link was added and is waiting for its first check. The old link stays until you remove it."
            : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span>The link was changed.{changedStore && ' Was that a mistake?'}</span>
                {changedStore && (
                  <>
                    <button
                      onClick={() => { setLinkBack(linkChanged.old); setLinkOf(changedStore) }}
                      className="px-3 py-1.5 bg-surface border border-border hover:bg-surface-hover text-text rounded-lg text-sm font-medium transition-colors"
                    >
                      Change it back
                    </button>
                    <span className="text-text-muted break-all">{linkChanged.old.url}</span>
                  </>
                )}
              </div>
            )}
        </div>
      )}

      {problem && (
        <section aria-label="Why this item can't be checked" className="bg-surface border border-border rounded-xl p-4 mb-6">
          <ProblemNotice
            text={sellers.length <= 1 ? problemText(problem) : storesProblemText(problem, sellers.every(s => s.problem), needsYou)}
            needsYou={needsYou}
            actions={itemActions(sellers.length <= 1 ? problemActions(problem) : needsYou ? ['add', 'stop', 'try'] : ['try'])}
            checking={checking}
            tried={itemResult()}
          />
        </section>
      )}

      {alertSetup.offer && <AlertSetupCard offer={alertSetup.offer} onClose={alertSetup.close} />}

      {/* The answer: what it costs, and whether that is a good price. */}
      <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
        {/* The picture beside the name on a phone, beside the price and the advice too on a wide screen. */}
        <div className="grid grid-cols-[auto_minmax(0,1fr)] sm:grid-rows-[auto_1fr] gap-x-3 sm:gap-x-5">
          <div className={`mb-3 sm:mb-0 sm:row-span-2 ${editing ? 'hidden sm:block' : ''}`}>
            <ProductPicture id={tracker.picture_id} large />
          </div>
          <div className={`flex flex-col sm:flex-row items-start sm:justify-between gap-2 sm:gap-3 mb-3 ${editing ? 'col-span-2 sm:col-span-1' : ''}`}>
            {editing ? (
              <div className="min-w-0 w-full sm:w-auto sm:flex-1 flex flex-wrap items-end gap-3">
                <label className="text-xs text-text-muted flex-1 min-w-48">
                  Name
                  <input
                    value={editName}
                    onChange={e => setEditName(e.target.value)}
                    className="block mt-1 bg-bg border border-border rounded-lg px-3 py-1.5 text-text text-lg font-bold w-full focus:outline-none focus:border-primary"
                  />
                </label>
                <label className="text-xs text-text-muted">
                  Check every
                  <select
                    value={editInterval}
                    onChange={e => setEditInterval(e.target.value)}
                    className="block mt-1 bg-bg border border-border rounded-lg px-2 py-2 text-text text-sm focus:outline-none focus:border-primary"
                  >
                    <option value="30">30 min</option>
                    <option value="60">1 hour</option>
                    <option value="180">3 hours</option>
                    <option value="360">6 hours</option>
                    <option value="720">12 hours</option>
                    <option value="1440">Day</option>
                  </select>
                </label>
              </div>
            ) : (
              <h1 className="min-w-0 max-w-full text-lg sm:text-2xl font-bold break-words">{tracker.name}</h1>
            )}
            <div className="flex-shrink-0">
              <StatusBadge status={tracker.status} />
            </div>
          </div>

          <div className="col-span-2 sm:col-span-1">
            {tracker.price_gap ? (
              <div className="mb-2">
                <div className="text-xl font-bold">{noPriceTitle(tracker.price_gap)}</div>
                <p className="text-sm text-text-muted mt-1">{noNewPriceReason(tracker)}</p>
              </div>
            ) : (
              <div className="text-3xl font-bold mb-2">
                {tracker.last_price != null ? formatMoney(tracker.last_price, currency) : 'No price yet'}
                {tracker.last_price != null && priceLabel(tracker.price_condition) && (
                  <span className="text-sm font-medium ml-2">{priceLabel(tracker.price_condition)}</span>
                )}
                {cheapest && sellers.length > 1 && (
                  <span className="text-sm font-normal text-text-muted ml-2">at {getHostname(cheapest.url)}</span>
                )}
              </div>
            )}
            <AIInsightsCard tracker={tracker} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 mt-4">
          {editing ? (
            <>
              <button onClick={handleSaveEdit} className="px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors">
                Save
              </button>
              <button onClick={() => { setEditing(false); setActionError(null) }} className="px-4 py-2 bg-surface-hover text-text-muted rounded-lg text-sm font-medium transition-colors">
                Cancel
              </button>
            </>
          ) : (
            <>
              {(toStore || sellers.length === 0) && (
                <SafeLink href={toStore?.url ?? tracker.url} className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors no-underline">
                  <ExternalLink className="w-4 h-4" /> Go to store
                </SafeLink>
              )}
              <button
                onClick={() => setShowPurchaseModal(true)}
                className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-success/15 text-success hover:bg-success/25 rounded-lg text-sm font-medium transition-colors"
              >
                <ShoppingBag className="w-4 h-4" />
                {purchases.length > 0 ? 'I bought another' : 'I bought this'}
              </button>
              <button onClick={handleCheck} disabled={checking} className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-surface-hover text-text-muted hover:text-text rounded-lg text-sm font-medium transition-colors disabled:opacity-50">
                <RefreshCw className={`w-4 h-4 ${checking ? 'animate-spin' : ''}`} />
                Check now
              </button>
              {stopped && (
                <button
                  onClick={async () => {
                    if (await change('resume this item', () => updateTracker(trackerId, { status: 'active' }))) await reload()
                  }}
                  className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-surface-hover text-text-muted hover:text-text rounded-lg text-sm font-medium transition-colors"
                >
                  <Play className="w-4 h-4" /> Resume
                </button>
              )}
              <button onClick={startEdit} className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-surface-hover text-text-muted hover:text-text rounded-lg text-sm font-medium transition-colors">
                <Pencil className="w-4 h-4" /> Edit
              </button>
              <button
                onClick={remove}
                disabled={deleting}
                className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-danger/10 text-danger hover:bg-danger/20 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
              >
                <Trash2 className="w-4 h-4" /> Delete
              </button>
            </>
          )}
        </div>
        {actionError && (
          <p role="alert" className="mt-3 text-sm rounded-lg px-3 py-2 text-danger bg-danger/10">{actionError}</p>
        )}
        {deleteFailed && (
          <p role="alert" className="mt-3 text-sm rounded-lg px-3 py-2 text-danger bg-danger/10">{DELETE_FAILED}</p>
        )}
        {checkFailed && !problem && (
          <div role="alert" className="mt-3 text-xs rounded-lg px-3 py-2 text-danger bg-danger/10">
            Couldn't check this item. Try again.
          </div>
        )}
        {/* Always here, so that a screen reader hears it change. */}
        <p role="status" aria-label="Last check" className={!problem && checkedNow ? 'mt-3 text-sm text-text-muted' : 'sr-only'}>
          {!problem && checkedNow ? itemResult() : null}
        </p>

        {(!!tracker.count_all_conditions || sellers.some(s => s.condition !== 'new')) && (
          <WhatCounts tracker={tracker} turnedOn={turnedOn && !sellers.some(s => s.condition === 'new')} onChanged={() => reloadCounted(false)} />
        )}

        {/* Switched on, so said here and not only in the closed part. */}
        {(doorbuster?.state === 'active' || doorbuster?.state === 'scheduled' || !!tracker.buy_armed) && (
          <div className="flex flex-wrap gap-2 mt-3">
            {doorbuster && doorbuster.state !== 'ended' && (
              <button onClick={openTools} className="inline-flex items-center gap-1.5 text-xs font-medium bg-warning/15 text-warning rounded-full px-2.5 py-1 text-left">
                <Zap className="w-3.5 h-3.5 flex-shrink-0" />
                {doorbuster.state === 'active'
                  ? `Doorbuster on until ${doorbuster.end.toLocaleString()}`
                  : `Doorbuster starts ${doorbuster.start.toLocaleString()}`}
              </button>
            )}
            {!!tracker.buy_armed && (
              <button onClick={openTools} className="inline-flex items-center gap-1.5 text-xs font-medium bg-warning/15 text-warning rounded-full px-2.5 py-1">
                <ShoppingBag className="w-3.5 h-3.5 flex-shrink-0" /> Buying help is on
              </button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mt-3 text-xs text-text-muted">
          <span>
            Checked {timeAgo(tracker.last_checked_at).toLowerCase()}
            {!stopped && `, every ${tracker.check_interval_minutes >= 60
              ? `${tracker.check_interval_minutes / 60}h`
              : `${tracker.check_interval_minutes}m`}`}
          </span>
          <button
            onClick={async () => {
              const next = !tracker.is_wishlisted
              const what = next ? 'add this to your wishlist' : 'take this off your wishlist'
              if (await change(what, () => setTrackerWishlist(trackerId, next))) await load()
            }}
            className={`px-2 py-1 rounded inline-flex items-center gap-1 ${
              tracker.is_wishlisted
                ? 'bg-primary text-white'
                : 'bg-surface border border-border text-text-muted hover:border-primary'
            }`}
            title={tracker.is_wishlisted ? 'Remove from wishlist' : 'Add to wishlist'}
          >
            {tracker.is_wishlisted ? '🎁 On wishlist' : '+ Add to wishlist'}
          </button>
          {tracker.added_by && <span className="min-w-0 break-words">Added by {tracker.added_by}</span>}
          {publicSlug && (
            <a href={`/p/${publicSlug}`} target="_blank" rel="noopener noreferrer" className="text-text-muted hover:text-primary">
              View public page →
            </a>
          )}
        </div>
        {tracker.tags && (
          <ItemTags
            trackerId={tracker.id}
            tags={tracker.tags}
            onChanged={tags => {
              tagChanges.current++
              setTracker(prev => (prev ? { ...prev, tags } : prev))
            }}
          />
        )}
      </div>

      {tracker.status === 'purchased' && purchases[0] && (
        <PurchasedBanner
          purchase={purchases[0]}
          totalPurchases={purchases.length}
          currency={sellerCurrencyById(purchases[0].tracker_url_id)}
          onViewAll={() => navigate(`/purchased?tracker=${tracker.id}`)}
        />
      )}

      <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h2 className="text-lg font-semibold">Price history</h2>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {CHART_RANGES.map(r => (
              <button
                key={r.value}
                onClick={() => setRange(r.value)}
                aria-pressed={range === r.value}
                className={`px-2.5 sm:px-3 py-1 rounded-lg text-xs font-medium transition-colors
                  ${range === r.value ? 'bg-primary text-white' : 'bg-surface-hover text-text-muted hover:text-text'}`}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
        {chartError && (
          <LoadFailed compact what="the price history" reason={chartError} onRetry={loadChart} />
        )}
        {prices && !(chartError && stale) ? (
          // Dimmed while another range is on its way.
          <div className={stale ? 'opacity-40' : ''} aria-busy={stale}>
            <Suspense fallback={<div className="flex items-center justify-center h-64 text-text-muted text-sm">Loading chart...</div>}>
              <PriceChart data={prices} threshold={tracker.threshold_price} currency={currency} currencyOfSeller={currencyOfSeller} />
            </Suspense>
          </div>
        ) : !chartError && (
          <div className="flex items-center justify-center h-64 text-text-muted text-sm">Loading chart...</div>
        )}

        <PriceFacts {...priceStats} currency={currency} allTimeLow={allTimeLow} newOnly={newOnly} />

        {prices && prices.length > 0 && !(chartError && stale) && (
          <details className={`mt-4 ${stale ? 'opacity-40' : ''}`}>
            <summary className="text-sm text-text-muted hover:text-text cursor-pointer">Latest prices, one by one</summary>
            <div className="mt-2 overflow-auto max-h-64">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-text-muted text-xs border-b border-border">
                    <th className="text-left py-2 font-medium">Date</th>
                    <th className="text-right py-2 font-medium">Price</th>
                  </tr>
                </thead>
                <tbody>
                  {[...prices].reverse().slice(0, 50).map(p => (
                    <tr key={p.id} className="border-b border-border/50">
                      <td className="py-2 text-text-muted">
                        {new Date(p.scraped_at.includes('Z') ? p.scraped_at : p.scraped_at + 'Z').toLocaleString()}
                      </td>
                      <td className="py-2 text-right font-medium">
                        {formatMoney(p.price, p.seller_url ? currencyOfSeller(p.seller_url) : currency)}
                        {priceLabel(p.condition) && <span className="block text-xs font-normal text-text-muted">{priceLabel(p.condition)}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </div>

      <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
        <div className="flex items-center gap-2 mb-4">
          <Store className="w-5 h-5 text-primary flex-shrink-0" />
          <h2 className="text-lg font-semibold">Stores</h2>
          <span className="text-xs text-text-muted">
            {sellers.length} watched
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-text-muted text-xs border-b border-border">
                <th className="text-left py-2 font-medium">Store</th>
                <th className="text-left py-2 font-medium pl-4">Condition</th>
                <th className="text-right py-2 font-medium">Price</th>
                <th className="text-left py-2 font-medium pl-4">Last checked</th>
                <th className="text-left py-2 font-medium pl-4">Status</th>
                <th className="py-2 w-8"></th>
              </tr>
            </thead>
            <tbody>
              {sellers.map(s => {
                const host = getHostname(s.url)
                // One store: the notice at the top says it.
                const explain = sellers.length > 1 ? s.problem : null
                const waiting = !s.problem && s.new_link_waiting
                return (
                  <Fragment key={s.id}>
                  <tr className={explain || waiting ? '' : 'border-b border-border/50'}>
                    <td className="py-2 pr-2 min-w-0">
                      <SafeLink
                        href={s.url}
                        className="text-text hover:text-primary flex items-center gap-1.5 no-underline"
                      >
                        <span className="truncate">{host}</span>
                        {s.position === 0 && (
                          <span className="text-[10px] text-text-muted bg-surface-hover rounded px-1.5 py-0.5 flex-shrink-0">main</span>
                        )}
                        {isLowest(s) && sellers.length > 1 && (
                          <span className="text-[10px] text-success bg-success/10 rounded px-1.5 py-0.5 flex-shrink-0">lowest</span>
                        )}
                        {s.availability === 'out_of_stock' && (
                          <span
                            className="text-[10px] text-warning bg-warning/10 rounded px-1.5 py-0.5 flex-shrink-0"
                            title="This store says it is out of stock — you'll get an alert when it returns"
                          >
                            out of stock
                          </span>
                        )}
                        {s.condition !== 'new' && (
                          <span
                            className={`text-[10px] rounded px-1.5 py-0.5 flex-shrink-0 ${conditionBadgeClass(s.condition)}`}
                            title={`Condition: ${CONDITION_LABELS[s.condition]}`}
                          >
                            {CONDITION_LABELS[s.condition]}
                          </span>
                        )}
                        <ExternalLink className="w-3 h-3 text-text-muted flex-shrink-0" />
                      </SafeLink>
                    </td>
                    <td className="py-2 pl-4">
                      <select
                        value={s.condition}
                        onChange={e => handleChangeSellerCondition(s.id, e.target.value as TrackerUrlCondition)}
                        className="bg-bg border border-border rounded px-2 py-0.5 text-xs text-text focus:outline-none focus:border-primary"
                        title="Change condition"
                      >
                        {CONDITION_OPTIONS.map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2 text-right font-medium whitespace-nowrap">
                      {s.last_price != null ? formatMoney(s.last_price, sellerCurrency(s)) : '--'}
                    </td>
                    <td className="py-2 pl-4 text-text-muted whitespace-nowrap">
                      {timeAgo(s.last_checked_at)}
                    </td>
                    <td className="py-2 pl-4">
                      {s.problem ? (
                        <span className={`text-xs ${s.problem.needs_you ? 'text-danger' : 'text-text-muted'}`}>
                          {s.problem.left_shop ? 'Led to another shop' : s.problem.kind === 'unknown' ? 'Not working' : FAILURE_KIND_LABELS[s.problem.kind]}
                        </span>
                      ) : waiting ? (
                        <span className="text-text-muted text-xs">Waiting</span>
                      ) : sellers.length > 1 && checkedNow?.[s.id] ? (
                        <span className="text-text-muted text-xs">{storeResult(s)}</span>
                      ) : stopped ? (
                        <span className="text-text-muted text-xs">Not checked</span>
                      ) : s.last_error ? (
                        // A note, not a failure (e.g. Shopify's limit put this check off).
                        <span className="text-text-muted text-xs break-words"><LinkedText text={localizeTimes(s.last_error)} /></span>
                      ) : (
                        <span className="text-text-muted text-xs">Active</span>
                      )}
                    </td>
                    <td className="py-2 text-right whitespace-nowrap">
                      <button
                        onClick={() => setLinkOf(s)}
                        aria-label={`Change the link to ${host}`}
                        title="Change link"
                        className="p-1 rounded text-text-muted hover:text-text hover:bg-surface-hover transition-colors"
                      >
                        <Link2 className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDeleteSeller(s.id)}
                        disabled={sellers.length <= 1}
                        title={sellers.length <= 1 ? 'An item needs at least one store' : 'Remove store'}
                        className="p-1 rounded text-text-muted hover:text-danger hover:bg-danger/10 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </td>
                  </tr>
                  {explain && (
                    <tr className="border-b border-border/50">
                      <td colSpan={6} className="pb-3">
                        {/* The table scrolls sideways on a phone; this stays in view, no wider than the screen. */}
                        <div className="sticky left-0 max-w-[calc(100vw-4.5rem)]">
                          <ProblemNotice
                            text={problemText(explain)}
                            needsYou={explain.needs_you}
                            actions={storeActions(s, problemActions(explain))}
                            checking={checking}
                            tried={storeResult(s)}
                          />
                        </div>
                      </td>
                    </tr>
                  )}
                  {waiting && (
                    <tr className="border-b border-border/50">
                      <td colSpan={6} className="pb-3">
                        <p className="sticky left-0 max-w-[calc(100vw-4.5rem)] text-text-muted text-xs">
                          Waiting for its first check.{sellers.length === 2 && ' The other link stays until you remove it.'}{sellers.length > 2 && ' The other links stay until you remove them.'}
                        </p>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="mt-4 flex flex-col sm:flex-row gap-2">
          <input
            ref={newStore}
            type="url"
            aria-label="Link to another store's page"
            value={newSellerUrl}
            onChange={e => setNewSellerUrl(e.target.value)}
            placeholder="https://www.retailer.com/product/..."
            className="flex-1 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text placeholder-text-muted/50 focus:outline-none focus:border-primary"
            onKeyDown={e => { if (e.key === 'Enter') handleAddSeller() }}
          />
          <select
            value={newSellerCondition}
            onChange={e => setNewSellerCondition(e.target.value as TrackerUrlCondition)}
            className="sm:max-w-44 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text focus:outline-none focus:border-primary"
            title="Condition at the new store"
          >
            {CONDITION_CHOICES.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <button
            onClick={handleAddSeller}
            disabled={!newSellerUrl.trim() || addingSellerBusy}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
          >
            <Plus className="w-4 h-4" />
            {addingSellerBusy ? 'Adding...' : 'Add store'}
          </button>
        </div>
        {sellerError && (
          <div className="mt-2 text-xs text-danger bg-danger/10 rounded-lg px-3 py-2">
            {sellerError}
          </div>
        )}
      </div>

      {overlap && overlap.count > 0 && (
        <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
          <div className="flex items-center gap-2 mb-3">
            <Users className="w-5 h-5 text-primary" />
            <h2 className="text-lg font-semibold">Community</h2>
          </div>
          <p className="text-text-muted text-sm">
            Also tracked by {overlap.count} {overlap.count === 1 ? 'other user' : 'others'}
            {overlap.names.length > 0 && (
              <> — shared by <span className="text-text font-medium">{overlap.names.join(', ')}</span></>
            )}
            .
          </p>
          {overlap.communityLow !== null
            && tracker?.last_price !== null
            && tracker?.last_price !== undefined
            && overlap.communityLow < tracker.last_price && (
              <div className="inline-flex items-center gap-1 text-sm text-success bg-success/10 rounded-full px-2.5 py-1 mt-3">
                <TrendingDown className="w-4 h-4" />
                Community low: {formatMoney(overlap.communityLow, currency)}
              </div>
            )}
        </div>
      )}

      <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
        <div className="flex items-center gap-2 mb-4">
          <Bell className="w-5 h-5 text-primary flex-shrink-0" />
          <h2 className="text-lg font-semibold">Alerts and target</h2>
        </div>
        {alertSetup.off && (
          <p className="text-sm text-text-muted mb-4">
            Alerts are off. <Link to="/settings" className="text-primary">Turn on</Link>
          </p>
        )}
        <TargetSettings tracker={tracker} stats={priceStats.stats} newOnly={newOnly} onTrackerUpdated={setTracker} />
        {alerts.length > 0 && (
          <div className="mt-6">
            <h3 className="font-semibold mb-2">Past alerts</h3>
            <div className="-mx-4">
              <AlertList alerts={alerts} currencyOf={a => a.currency ?? (a.seller_url ? currencyOfSeller(a.seller_url) : currency)} />
            </div>
          </div>
        )}
      </div>

      <MoreTools
        tracker={tracker}
        showArm={showArm}
        open={toolsOpen}
        onOpenChange={setToolsOpen}
        onChanged={load}
      />

      {linkOf && (
        <ChangeLinkModal
          tracker={tracker}
          store={linkOf}
          back={linkBack}
          onClose={closeLink}
          onChanged={(change, justTurnedOn) => {
            closeLink()
            setLinkChanged({
              old: { url: linkOf.url, condition: linkOf.condition },
              // It has the old store's place.
              storeId: change.stores.find(s => s.position === linkOf.position)?.id,
              added: change.added,
            })
            // The check before it was of the old link.
            setCheck(null)
            setSellers(change.stores)
            reloadCounted(justTurnedOn)
          }}
        />
      )}

      {showPurchaseModal && (
        <PurchaseModal
          tracker={tracker}
          firstPrice={prices?.find(p => conditionCounts(tracker, p.condition))?.price ?? tracker.last_price}
          sellers={sellers.map(s => ({ id: s.id, label: s.url, currency: sellerCurrency(s), condition: s.condition }))}
          currency={currency}
          onClose={() => setShowPurchaseModal(false)}
          onSubmit={async (values) => {
            const { purchase, tracker: updated } = await createPurchase(trackerId, values)
            setPurchases([purchase, ...purchases])
            setTracker(prev => (prev ? { ...updated, tags: prev.tags } : updated))
            // No toast lib in this app — the banner + updated status badge
            // serve as the confirmation. Reload to refresh stats / sparkline.
            await reload()
          }}
        />
      )}

    </div>
  )
}
