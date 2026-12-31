import { useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Folder } from 'lucide-react'
import { getTrackers, getTrackerStats, getSettings } from '../api'
import type { TrackerStat } from '../api'
import type { Tracker } from '../types'
import TrackerCard from '../components/TrackerCard'
import useTitle from '../useTitle'
import { isBelowTarget, isErrored } from '../lib/dashboard-sort'
import { canonicalDomain } from '../lib/domains'
import { alertsConfigured } from '../lib/alert-channels'
import { errorText } from '../lib/error-text'
import { LoadFailed } from '../components/LoadFailed'

export default function Category() {
  const { domain: rawDomain } = useParams<{ domain: string }>()
  const domain = rawDomain ? decodeURIComponent(rawDomain) : ''
  const [trackers, setTrackers] = useState<Tracker[]>([])
  const [stats, setStats] = useState<Record<string, TrackerStat>>({})
  const [notificationsConfigured, setNotificationsConfigured] = useState(true)
  const [loading, setLoading] = useState(true)
  // Whether trackers have ever arrived: until then, no list isn't an empty list.
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  useTitle(domain || 'Store')

  // Only the newest load may answer: one from before a delete still has the item.
  const latest = useRef(0)
  const load = async () => {
    const mine = ++latest.current
    try {
      const [data, trackerStats, settings] = await Promise.all([getTrackers(), getTrackerStats(), getSettings()])
      if (mine !== latest.current) return
      setTrackers(data.filter(t => canonicalDomain(t.url) === domain))
      setStats(trackerStats)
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

  useEffect(() => { load() }, [domain])

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>
  }

  if (!loaded) return <LoadFailed what="your items" reason={loadError} onRetry={load} />

  // Same grouping/sort as Dashboard so users see familiar order
  const errored = trackers.filter(isErrored)
  const erroredIds = new Set(errored.map(t => t.id))
  const remaining = trackers.filter(t => !erroredIds.has(t.id))
  const paused = remaining.filter(t => t.status === 'paused')
  const active = remaining.filter(t => t.status === 'active')
  const belowTarget = active.filter(isBelowTarget)
  const activeOther = active.filter(t => !belowTarget.includes(t))
  const sorted = [...errored, ...belowTarget, ...activeOther, ...paused]

  return (
    <div>
      <Link to="/" className="inline-flex items-center gap-1.5 text-text-muted hover:text-text text-sm mb-4 no-underline">
        <ArrowLeft className="w-4 h-4" />
        Back to Dashboard
      </Link>

      {loadError && (
        <div className="mb-4">
          <LoadFailed compact what="the latest prices, so these may be out of date" reason={loadError} onRetry={load} />
        </div>
      )}

      <div className="flex items-center gap-3 mb-6">
        <Folder className="w-6 h-6 text-primary flex-shrink-0" />
        <div className="min-w-0">
          <h1 className="text-2xl font-bold truncate">{domain}</h1>
          <p className="text-text-muted text-sm mt-0.5">
            {sorted.length} item{sorted.length !== 1 ? 's' : ''}
            {errored.length > 0 && <span className="text-danger"> &middot; {errored.length} error{errored.length !== 1 ? 's' : ''}</span>}
          </p>
        </div>
      </div>

      {sorted.length === 0 ? (
        <div className="text-text-muted text-center py-12">No items from this store.</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {sorted.map(tracker => (
            <TrackerCard
              key={tracker.id}
              tracker={tracker}
              sparklineData={stats[tracker.id]?.sparkline || []}
              minPrice={stats[tracker.id]?.min_price ?? null}
              onUpdate={load}
              onDeleted={() => handleDeleted(tracker.id)}
              notificationsConfigured={notificationsConfigured}
            />
          ))}
        </div>
      )}
    </div>
  )
}
