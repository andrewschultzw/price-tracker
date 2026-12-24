import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Bell, Inbox, Search } from 'lucide-react'
import { getNotificationHistory, markNotificationsRead, type NotificationHistoryRow } from '../api'
import { NOTIFICATIONS_READ_EVENT } from '../useNotificationCount'
import useTitle from '../useTitle'
import { AlertList } from '../components/AlertList'
import { alertCurrency } from '../lib/money'
import { searchAlerts } from '../lib/alert-history'
import { errorText } from '../lib/error-text'
import { LoadFailed } from '../components/LoadFailed'

// The most the server sends at once.
const MOST = 500

function howMany(rows: number, found: number, searching: boolean): string {
  const all = rows >= MOST ? `the latest ${MOST} alerts` : `${rows} alert${rows === 1 ? '' : 's'}`
  if (searching) return `${found} of ${all}`
  return rows >= MOST ? `The latest ${MOST} alerts for all your items.` : `${all} for all your items.`
}

export default function NotificationsPage() {
  useTitle('Notifications')
  // Null until they have loaded.
  const [rows, setRows] = useState<NotificationHistoryRow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  const load = async () => {
    try {
      setRows(await getNotificationHistory(undefined, MOST))
      setLoadError(null)
    } catch (err) {
      console.error('Failed to load notifications', err)
      setLoadError(errorText(err))
      return
    }
    // Reading the page IS reading the notifications (so not when they failed
    // to load): bulk mark-read, then tell any mounted badge (bell, drawer) to
    // refetch its count now instead of waiting for the next route change.
    try {
      await markNotificationsRead()
      window.dispatchEvent(new Event(NOTIFICATIONS_READ_EVENT))
    } catch (err) {
      console.error('Failed to mark notifications read', err)
    }
  }
  useEffect(() => { load() }, [])

  if (loadError) return <LoadFailed what="your notifications" reason={loadError} onRetry={load} />
  if (rows === null) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>
  }

  const found = searchAlerts(rows, query)

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-3">
          <Inbox className="w-6 h-6 text-primary flex-shrink-0" />
          <div>
            <h1 className="text-2xl font-bold">Notifications</h1>
            <p role="status" className="text-text-muted text-sm mt-0.5">
              {rows.length === 0 ? 'No notifications sent yet.' : howMany(rows.length, found.length, query.trim() !== '')}
            </p>
          </div>
        </div>
        {rows.length > 0 && (
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Item, store, reason…"
              aria-label="Search alerts"
              className="pl-9 pr-3 py-2 w-full bg-surface border border-border rounded-lg text-sm text-text placeholder:text-text-muted focus:outline-none focus:border-primary/60"
            />
          </div>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="bg-surface border border-border rounded-xl p-8 text-center text-text-muted">
          <Bell className="w-12 h-12 mx-auto mb-3 opacity-40" />
          <p>When an item reaches your target, hits a record low or comes back in stock, the alert we send you is listed here.</p>
          <p className="mt-2">Choose how alerts reach you in <Link to="/settings" className="text-primary hover:underline">Settings</Link>.</p>
        </div>
      ) : found.length === 0 ? (
        <div className="bg-surface border border-border rounded-xl p-8 text-center text-text-muted">
          <p className="break-words">No alerts match "{query.trim()}".</p>
          <button type="button" onClick={() => setQuery('')} className="mt-3 text-primary hover:underline">Show all alerts</button>
        </div>
      ) : (
        <div className="bg-surface border border-border rounded-xl overflow-hidden">
          <AlertList alerts={found} currencyOf={alertCurrency} showItem />
        </div>
      )}
    </div>
  )
}
