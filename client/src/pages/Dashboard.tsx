import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Plus, Package, RefreshCw } from 'lucide-react'
import { getTrackers, getTrackerStats, getSettings, getOverlapCounts, checkTracker } from '../api'
import type { TrackerStat } from '../api'
import type { Tracker } from '../types'
import TrackerCard from '../components/TrackerCard'
import CategoryCard from '../components/CategoryCard'
import StatCards from '../components/StatCards'
import WelcomeModal from '../components/WelcomeModal'
import { AlertSetupCard } from '../components/AlertSetupCard'
import DashboardToolbar from '../components/DashboardToolbar'
import useTitle from '../useTitle'
import { buildDashboardLayout, isErrored, isBelowTarget } from '../lib/dashboard-sort'
import { parseFilter, parseSort, parseTag, tagsIn, filterTrackers, filterCounts, sortTrackers, FILTER_LABELS } from '../lib/dashboard-filter'
import { countByFailureKind } from '../lib/failure-kind'
import { alertsConfigured } from '../lib/alert-channels'
import { useAlertSetup } from '../lib/use-alert-setup'
import { errorText } from '../lib/error-text'
import { LoadFailed } from '../components/LoadFailed'

export default function Dashboard() {
  const [trackers, setTrackers] = useState<Tracker[]>([])
  const [stats, setStats] = useState<Record<string, TrackerStat>>({})
  const [notificationsConfigured, setNotificationsConfigured] = useState(true)
  const [overlapCounts, setOverlapCounts] = useState<Record<number, number>>({})
  const [loading, setLoading] = useState(true)
  // Whether trackers have ever arrived: until then, no list isn't an empty list.
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const [query, setQuery] = useState('')
  const [checkingAll, setCheckingAll] = useState(false)
  const [checkAllError, setCheckAllError] = useState<string | null>(null)
  const alertSetup = useAlertSetup(trackers.length > 0)

  // Filter/sort mode are URL-driven so a filtered view is shareable/
  // bookmarkable and survives a page refresh. Search text stays local
  // component state — it's transient, not something you'd want to link to.
  const filter = parseFilter(searchParams.get('filter'))
  const sort = parseSort(searchParams.get('sort'))
  const tags = useMemo(() => tagsIn(trackers), [trackers])
  const tag = parseTag(searchParams.get('tag'), tags)
  useTitle(filter === 'all' ? 'Dashboard' : `Dashboard — ${FILTER_LABELS[filter]}`)

  const setParam = (key: 'filter' | 'sort' | 'tag', value: string, defaultValue: string) => {
    const next = new URLSearchParams(searchParams)
    if (value === defaultValue) next.delete(key)
    else next.set(key, value)
    setSearchParams(next, { replace: true })
  }

  // Only the newest load may answer: one from before a delete still has the item.
  const latest = useRef(0)
  const load = async () => {
    const mine = ++latest.current
    try {
      const [data, trackerStats, settings, counts] = await Promise.all([getTrackers(), getTrackerStats(), getSettings(), getOverlapCounts()])
      if (mine !== latest.current) return
      setTrackers(data)
      setStats(trackerStats)
      setOverlapCounts(counts)
      setLoaded(true)
      setLoadError(null)
      setLoading(false)
      setNotificationsConfigured(await alertsConfigured(settings))
    } catch (err) {
      const message = errorText(err)
      if (mine !== latest.current) return
      // On its way to the sign-in page: stay as it is.
      if (message === null) return
      console.error('Failed to load trackers', err)
      setLoadError(message)
      setLoading(false)
    }
  }

  // Taken away at once, so it is gone even if the load after it fails.
  const handleDeleted = (id: number) => {
    setTrackers(before => before.filter(t => t.id !== id))
    void load()
  }

  useEffect(() => { load() }, [])

  // Restores the "Check All Now" bulk re-check that lived on the standalone
  // /errors page before Task 3 folded it into the dashboard filter. Fans
  // out checkTracker() over every currently-errored tracker in parallel —
  // the server's PQueue caps real scrape concurrency, so firing them all at
  // once is safe. allSettled (not all()) so one failed re-check doesn't
  // abort the rest; every errored tracker gets a fresh attempt regardless.
  const handleCheckAll = async () => {
    const erroredTrackers = trackers.filter(isErrored)
    if (erroredTrackers.length === 0 || checkingAll) return
    setCheckingAll(true)
    setCheckAllError(null)
    try {
      const results = await Promise.allSettled(erroredTrackers.map(t => checkTracker(t.id)))
      const failed = results.filter(r => r.status === 'rejected').length
      if (failed > 0) {
        setCheckAllError(`Couldn't check ${failed} item${failed !== 1 ? 's' : ''}. Try again in a moment.`)
      }
      await load()
    } finally {
      setCheckingAll(false)
    }
  }

  // Hooks must run on every render in the same order — keep these above
  // the loading/empty early returns. Both derivations are cheap (single
  // pass over the trackers array) so the wasted work on the loading
  // render is negligible compared with the bug a hooks-order mismatch
  // causes: React unmounts the whole tree and you get a blank page.
  const counts = useMemo(() => filterCounts(trackers), [trackers])
  const failureGroups = useMemo(() => countByFailureKind(trackers.filter(isErrored)), [trackers])
  const visibleTrackers = useMemo(
    () => sortTrackers(filterTrackers(trackers, filter, query, tag), sort),
    [trackers, filter, query, tag, sort],
  )

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>
  }

  if (!loaded) return <LoadFailed what="your items" reason={loadError} onRetry={load} />

  if (trackers.length === 0) {
    return (
      <>
        <WelcomeModal hasNoTrackers={true} />
        <div className="flex flex-col items-center justify-center h-80 gap-4">
          <Package className="w-16 h-16 text-text-muted/50" />
          <h2 className="text-xl font-semibold text-text">No items yet</h2>
          <p className="text-text-muted">Paste a link to a product, and we watch its price.</p>
          <Link
            to="/add"
            className="flex items-center gap-2 px-5 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg font-medium transition-colors no-underline"
          >
            <Plus className="w-4 h-4" />
            Add item
          </Link>
        </div>
      </>
    )
  }

  // Header counts describe the whole (non-purchased) collection, not the
  // currently narrowed view — a chip that filters the grid down to "Errors"
  // shouldn't also make the "X active" summary above it read as 0.
  const { totalErrored, totalActive } = buildDashboardLayout(trackers.filter(t => t.status !== 'purchased'))

  // "Smart" sort keeps the categorized/bucketed layout (errors first, then
  // below-target, then active, then paused, with same-domain overflow
  // collapsed into CategoryCards). Any explicit sort (price/recent/alpha)
  // overrides that grouping — the user asked for one specific order, so we
  // render a flat list instead of re-bucketing on top of it. With a tag
  // chosen no store is folded up: its page lists all its items, whatever
  // their tags.
  const items = sort === 'smart'
    ? buildDashboardLayout(visibleTrackers, { collapse: tag === '' }).items
    : visibleTrackers.map(tracker => ({ kind: 'tracker' as const, tracker }))

  return (
    <div>
      {alertSetup.offer && (
        <AlertSetupCard offer={alertSetup.offer} onClose={() => { alertSetup.close(); load() }} />
      )}

      {loadError && (
        <div className="mb-4">
          <LoadFailed compact what="the latest prices, so these may be out of date" reason={loadError} onRetry={load} />
        </div>
      )}

      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold">Dashboard</h1>
          <p className="text-text-muted text-sm mt-1">
            {trackers.length} item{trackers.length !== 1 ? 's' : ''} &middot;{' '}
            {totalActive} active
            {totalErrored > 0 && <span className="text-danger"> &middot; {totalErrored} error{totalErrored !== 1 ? 's' : ''}</span>}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Link
            to="/add"
            className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors no-underline"
          >
            <Plus className="w-4 h-4" />
            Add item
          </Link>
        </div>
      </div>

      <DashboardToolbar
        filter={filter}
        counts={counts}
        sort={sort}
        query={query}
        tag={tag}
        tags={tags}
        onTagChange={t => setParam('tag', t, '')}
        onQueryChange={setQuery}
        onFilterChange={f => setParam('filter', f, 'all')}
        onSortChange={s => setParam('sort', s, 'smart')}
      />

      {filter === 'errors' && counts.errors > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex flex-wrap gap-2" aria-label="Errors by cause">
            {failureGroups.map(g => (
              <span
                key={g.kind}
                data-testid={`failure-kind-${g.kind}`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium text-danger bg-danger/10"
              >
                {g.label}
                <span className="font-semibold">{g.count}</span>
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={handleCheckAll}
            disabled={checkingAll}
            className="flex items-center justify-center gap-2 px-4 py-2 border border-primary text-primary hover:bg-primary/10 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${checkingAll ? 'animate-spin' : ''}`} />
            {checkingAll ? `Checking ${counts.errors}...` : 'Check All Now'}
          </button>
        </div>
      )}

      {checkAllError && (
        <div className="mb-4 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{checkAllError}</div>
      )}

      <StatCards trackers={trackers} counts={counts} onSelectFilter={f => setParam('filter', f, 'all')} />

      {items.length === 0 ? (
        <div className="flex items-center justify-center h-40 text-text-muted text-sm">
          No items{tag && ` tagged "${tag}"`} match this filter — {FILTER_LABELS[filter]}.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {items.map(item =>
            item.kind === 'tracker' ? (
              <TrackerCard
                key={`t-${item.tracker.id}`}
                tracker={item.tracker}
                sparklineData={stats[item.tracker.id]?.sparkline || []}
                minPrice={stats[item.tracker.id]?.min_price ?? null}
                onUpdate={load}
                onDeleted={() => handleDeleted(item.tracker.id)}
                notificationsConfigured={notificationsConfigured}
                overlapCount={overlapCounts[item.tracker.id] ?? 0}
                isPurchased={item.tracker.status === 'purchased'}
                glow={isBelowTarget(item.tracker)}
              />
            ) : (
              <CategoryCard
                key={`c-${item.hostname}`}
                hostname={item.hostname}
                trackers={item.trackers}
              />
            ),
          )}
        </div>
      )}
    </div>
  )
}
