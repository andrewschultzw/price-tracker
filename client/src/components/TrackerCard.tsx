import { Link, useNavigate } from 'react-router-dom'
import { ExternalLink, Clock, RefreshCw, BellOff, TrendingDown, Store, Trash2, Users, Zap } from 'lucide-react'
import type { Tracker } from '../types'
import ProductPicture from './ProductPicture'
import StatusBadge from './StatusBadge'
import Sparkline from './Sparkline'
import { VerdictPill } from './VerdictPill'
import { targetNote } from '../lib/advice'
import { CONDITION_LABELS, noNewPriceReason, noPriceTitle, priceLabel, priceNow } from '../lib/condition'
import { checkTracker } from '../api'
import { useEffect, useState } from 'react'
import { localizeTimes } from '../lib/local-time'
import { problemShort } from '../lib/problem'
import { DELETE_FAILED, useDeleteItem } from '../lib/use-delete-item'
import { SafeLink, LinkedText } from './SafeLink'
import { currencyFor, formatMoney } from '../lib/money'

/**
 * Mirrors the server-side isDoorbusterActive() helper in queries.ts. The
 * feature is only "on" when all three doorbuster fields are populated AND
 * `now` falls inside [start, end]. Anything else returns false so the
 * badge stays hidden.
 */
function isDoorbusterActiveClient(tracker: Tracker): boolean {
  if (!tracker.doorbuster_start_at || !tracker.doorbuster_end_at || !tracker.doorbuster_interval_minutes) {
    return false
  }
  const now = new Date()
  const start = new Date(tracker.doorbuster_start_at)
  const end = new Date(tracker.doorbuster_end_at)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return false
  return now >= start && now <= end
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

function getHostname(url: string): string {
  try { return new URL(url).hostname } catch { return url }
}

function getFaviconUrl(url: string): string {
  const hostname = getHostname(url)
  // Local proxy so we don't leak the user's retailer list to a third party
  // (see server/src/routes/favicon.ts).
  return `/api/favicon?domain=${encodeURIComponent(hostname)}`
}

/** How many of an item's tags its card shows; its page has them all. */
const TAGS_SHOWN = 3

interface Props {
  tracker: Tracker
  sparklineData: number[]
  minPrice?: number | null
  onUpdate: () => void
  /** The item was deleted here: take the card away. */
  onDeleted: () => void
  notificationsConfigured?: boolean
  overlapCount?: number
  /**
   * Dim the card when the tracker has been purchased. The dashboard hides
   * these by default but the user can opt-in to see them via the
   * "Show purchased" toggle; muted styling signals "completed" while
   * keeping the card navigable.
   */
  isPurchased?: boolean
  /**
   * Highlights the card with the bit-border-glow treatment when the
   * tracker is currently below its target price — a stronger visual cue
   * than the price text alone that this is a live deal.
   */
  glow?: boolean
}

export default function TrackerCard({ tracker, sparklineData, minPrice = null, onUpdate, onDeleted, notificationsConfigured = true, overlapCount, isPurchased = false, glow = false }: Props) {
  const [checking, setChecking] = useState(false)
  // The check asked for here: 'failed' couldn't be run, 'no_luck' read none of the stores.
  const [checkResult, setCheckResult] = useState<'failed' | 'no_luck' | null>(null)
  const { deleting, failed: deleteFailed, remove } = useDeleteItem(tracker, 'tracker card', onDeleted)
  const navigate = useNavigate()
  // Fresh results from elsewhere (Check All, the scheduler) retire a stale
  // message.
  useEffect(() => setCheckResult(null), [tracker.last_checked_at])

  const handleCheck = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setChecking(true)
    setCheckResult(null)
    try {
      const results = Object.values((await checkTracker(tracker.id)).store_checks)
      if (results.includes('failed') && !results.includes('read')) setCheckResult('no_luck')
      onUpdate()
    } catch (err) {
      // A check that ran but failed to scrape still returns OK
      // (store_checks says so). Reaching here means the request
      // itself failed (server error, tracker gone, session expired,
      // network), so say so.
      console.error('tracker card: check failed', {
        trackerId: tracker.id,
        error: err instanceof Error ? err.message : String(err),
      })
      setCheckResult('failed')
    } finally {
      setChecking(false)
    }
  }

  const price = priceNow(tracker)
  const belowThreshold = tracker.threshold_price && price && price <= tracker.threshold_price
  // A tracker is "at its low" when the current price equals the historical
  // minimum (within a cent to avoid float nonsense). This is the signal that
  // the current price is an actual historical deal, not just below threshold.
  // Only at a good price: one that never moved is always "at its low".
  const atHistoricalLow =
    tracker.ai_verdict_tier === 'BUY' && minPrice != null && price != null && Math.abs(price - minPrice) < 0.01
  const note = targetNote(tracker)
  const tags = tracker.tags ?? []
  const sellerCount = tracker.seller_count ?? 1
  const needingYou = tracker.stores_needing_you ?? 0
  const failingStores = tracker.errored_seller_count ?? 0
  const stopped = tracker.status === 'paused' || tracker.status === 'purchased'
  // The server's message, only while nothing is failing: a failure's own
  // words come from its kind.
  const checkNote = tracker.last_error && !stopped && tracker.consecutive_failures === 0 && !tracker.blocked_seller_count
    ? localizeTimes(tracker.last_error) : null
  const bestSellerHost = (() => {
    if (!tracker.best_seller_url) return null
    try { return new URL(tracker.best_seller_url).hostname.replace(/^www\./, '') } catch { return null }
  })()

  // The whole card opens the tracker, but the card isn't one big <a>: it holds
  // store links and buttons, and <a> can't contain either. The name is the
  // real link (keyboard, screen readers, right click); a click anywhere else
  // on the card follows it, and a middle or Ctrl/Cmd click opens a new tab.
  // Clicks on the card's own links and buttons, and drags that select text,
  // are left alone. An overlay link would be simpler but would hide the
  // card's hover tooltips. Keyboard focus on the name outlines the whole card
  // (an outline, not a ring: .bit-border-glow's unlayered box-shadow would
  // override a ring on below-target cards).
  const trackerPath = `/tracker/${tracker.id}`
  // The tracker's store says the currency: its key (where the link led),
  // else the link as typed.
  const currency = currencyFor(tracker.normalized_url ?? tracker.url)
  const openCard = (e: React.MouseEvent<HTMLDivElement>, newTab: boolean) => {
    const control = (e.target as Element).closest('a, button')
    if (control && e.currentTarget.contains(control)) return
    if (window.getSelection()?.toString()) return
    if (newTab) window.open(trackerPath, '_blank', 'noopener')
    else navigate(trackerPath)
  }

  return (
    <div
      data-testid="tracker-card"
      onClick={e => openCard(e, e.metaKey || e.ctrlKey)}
      onAuxClick={e => { if (e.button === 1) openCard(e, true) }}
      className={`group cursor-pointer bg-surface border border-border rounded-xl p-5 hover:border-primary/50 hover:shadow-[0_0_20px_rgba(99,102,241,0.08)] has-[h3_a:focus-visible]:outline-2 has-[h3_a:focus-visible]:outline-offset-2 has-[h3_a:focus-visible]:outline-primary transition-all ${isPurchased ? 'opacity-60' : ''}${glow ? ' bit-border-glow' : ''}`}
    >
      {/* The name keeps at least basis-28: a status too long to stand beside it goes below. */}
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 mb-3">
        <ProductPicture id={tracker.picture_id} />
        <div className="grow basis-28 min-w-0">
          <h3 className="text-text font-semibold text-base leading-snug line-clamp-2 break-words">
            <Link to={trackerPath} className="text-inherit no-underline focus-visible:outline-none">
              {tracker.name}
            </Link>
          </h3>
          {isDoorbusterActiveClient(tracker) && (
            <div className="mt-1 flex">
              <span
                className="inline-flex items-center gap-0.5 text-[10px] font-medium bg-warning/15 text-warning rounded px-1.5 py-0.5 flex-shrink-0"
                title={`Doorbuster: checking every ${tracker.doorbuster_interval_minutes} min until ${new Date(tracker.doorbuster_end_at!).toLocaleString()}`}
              >
                <Zap className="w-3 h-3" />
                Doorbuster
              </span>
            </div>
          )}
          {overlapCount !== undefined && overlapCount > 0 && (
            <div className="inline-flex items-center gap-1 text-xs text-text-muted bg-surface-hover rounded-full px-2 py-0.5 mt-1">
              <Users className="w-3 h-3" />
              Also tracked by {overlapCount}
            </div>
          )}
          <SafeLink
            href={tracker.url}
            className="text-text-muted text-xs hover:text-primary flex items-center gap-1.5 mt-0.5 truncate"
          >
            <img
              src={getFaviconUrl(tracker.url)}
              alt=""
              className="w-3.5 h-3.5 rounded-sm flex-shrink-0"
              onError={e => { (e.target as HTMLImageElement).style.display = 'none' }}
            />
            <span className="truncate">{getHostname(tracker.url)}</span>
            <ExternalLink className="w-3 h-3 flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
          </SafeLink>
        </div>
        <StatusBadge status={tracker.status} />
      </div>

      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2 flex-wrap">
            {tracker.price_gap ? (
              <div className="text-base font-bold text-text">{noPriceTitle(tracker.price_gap)}</div>
            ) : (
              <div className={`text-3xl font-bold tracking-tight ${belowThreshold ? 'text-success' : 'text-text'}`}>
                {price != null ? formatMoney(price, currency) : '--'}
              </div>
            )}
            {price != null && priceLabel(tracker.price_condition) && (
              <span className="text-xs font-medium text-text-muted">{priceLabel(tracker.price_condition)}</span>
            )}
            <VerdictPill tier={tracker.ai_verdict_tier ?? null} reasonKey={tracker.ai_verdict_reason_key} />
          </div>
          {tracker.ai_verdict_tier && (
            <p className="text-xs text-text-muted mt-0.5">
              {tracker.ai_verdict_reason}
              {note && <span className="text-success"> {note}</span>}
            </p>
          )}
          {tracker.price_gap && <p className="text-xs text-text-muted mt-0.5">{noNewPriceReason(tracker)}</p>}
          {tracker.uncounted && (
            <p className="text-xs text-text-muted mt-0.5">
              {CONDITION_LABELS[tracker.uncounted.condition]}: {formatMoney(tracker.uncounted.price, currency)}, not counted
            </p>
          )}
          {sellerCount > 1 && bestSellerHost && !tracker.price_gap && (
            <div className="text-[11px] text-text-muted mt-0.5 truncate" title={`Lowest price across ${sellerCount} stores`}>
              lowest at <SafeLink href={tracker.best_seller_url} className="text-text hover:text-primary hover:underline">{bestSellerHost}</SafeLink>
            </div>
          )}
          <div className="text-xs text-text-muted mt-0.5 flex items-center gap-2 flex-wrap">
            {tracker.threshold_price && (
              <span>
                Target: <span className="text-warning">{formatMoney(tracker.threshold_price, currency)}</span>
              </span>
            )}
            {minPrice != null && (
              <span title="The lowest price recorded for this item">
                Low: <span className={atHistoricalLow ? 'text-success font-semibold' : 'text-text'}>
                  {formatMoney(minPrice, currency)}
                </span>
              </span>
            )}
            {sellerCount > 1 && (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-medium text-primary bg-primary/10 rounded-full px-2 py-0.5"
                title={`${sellerCount} stores watched`}
              >
                <Store className="w-3 h-3" />
                {sellerCount} stores
              </span>
            )}
            {tracker.recent_low_tier ? (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-medium text-success bg-success/10 rounded-full px-2 py-0.5"
                title="You got a record-low alert for this item in the last 48 hours"
              >
                <TrendingDown className="w-3 h-3" />
                {tracker.recent_low_tier === 'low_all_time'
                  ? 'all-time low'
                  : tracker.recent_low_tier === 'low_90d'
                    ? '90-day low'
                    : '30-day low'}
              </span>
            ) : atHistoricalLow && (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-medium text-success bg-success/10 rounded-full px-2 py-0.5"
                title="Current price matches the all-time low"
              >
                <TrendingDown className="w-3 h-3" />
                at low
              </span>
            )}
            {(tracker.oos_seller_count ?? 0) > 0 &&
              tracker.oos_seller_count === tracker.seller_count && (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-medium text-warning bg-warning/10 rounded-full px-2 py-0.5"
                title="Every store says this is out of stock."
              >
                out of stock
              </span>
            )}
            {belowThreshold && !notificationsConfigured && (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-medium text-warning bg-warning/10 rounded-full px-2 py-0.5"
                title="This item is at or below its target, but you haven't chosen where alerts go. Do that in Settings."
              >
                <BellOff className="w-3 h-3" />
                alerts off
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-col items-end gap-2 flex-shrink-0">
          <Sparkline data={sparklineData} className="opacity-60 group-hover:opacity-100 transition-opacity" />
          <div className="text-xs text-text-muted flex items-center gap-1">
            <Clock className="w-3 h-3" />
            {timeAgo(tracker.last_checked_at)}
          </div>
          {/* Under the time, not beside it: the price and its advice need the width. */}
          <div className="flex items-center gap-4">
            <button
              onClick={handleCheck}
              disabled={checking}
              className="p-1.5 rounded-lg hover:bg-surface-hover text-text-muted hover:text-primary transition-colors disabled:opacity-50"
              title="Check now"
            >
              <RefreshCw className={`w-4 h-4 ${checking ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={remove}
              disabled={deleting}
              aria-label={`Delete ${tracker.name}`}
              className="p-1.5 rounded-lg text-text-muted hover:bg-danger/10 hover:text-danger focus-visible:bg-danger/10 focus-visible:text-danger transition-colors disabled:opacity-50"
              title="Delete"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {tags.length > 0 && (
        <ul aria-label="Tags" className="mt-3 flex flex-wrap gap-1.5 text-[11px] text-text-muted">
          {tags.slice(0, TAGS_SHOWN).map(tag => (
            <li key={tag} className="max-w-full truncate border border-border rounded-full px-2 py-0.5">{tag}</li>
          ))}
          {tags.length > TAGS_SHOWN && (
            <li className="px-1 py-0.5" title={tags.slice(TAGS_SHOWN).join(', ')}>{tags.length - TAGS_SHOWN} more</li>
          )}
        </ul>
      )}

      {tracker.problem && (
        <div className={`mt-3 text-xs rounded-lg px-3 py-2 flex items-start justify-between gap-3 ${
          tracker.problem.needs_you ? 'text-danger bg-danger/10' : 'text-text-muted bg-surface-hover'}`}
        >
          <span>{problemShort(tracker.problem)}</span>
          {tracker.problem.needs_you && (
            <Link to={`/tracker/${tracker.id}`} className="font-medium underline whitespace-nowrap text-danger">Fix this</Link>
          )}
        </div>
      )}
      {!tracker.problem?.needs_you && needingYou > 0 ? (
        <div className="mt-3 text-xs rounded-lg px-3 py-2 text-text-muted bg-surface-hover">
          {needingYou} of {sellerCount} stores {needingYou === 1 ? 'needs' : 'need'} a look
        </div>
      ) : !tracker.problem && !stopped && failingStores > 0 ? (
        // Why it is among the errors, though the item itself works.
        <div className="mt-3 text-xs rounded-lg px-3 py-2 text-text-muted bg-surface-hover">
          {failingStores} of {sellerCount} stores couldn't be checked. We'll try again.
        </div>
      ) : !tracker.problem && checkNote !== null && checkResult !== 'no_luck' && (
        // Not a failure (e.g. Shopify's limit put a check off). Two lines, so
        // the time at its end isn't cut off.
        <div title={checkNote} className="mt-3 text-xs rounded-lg px-3 py-2 text-text-muted bg-surface-hover line-clamp-2">
          <LinkedText text={checkNote} />
        </div>
      )}

      {checkResult === 'no_luck' && (
        <div role="status" className="mt-3 text-xs rounded-lg px-3 py-2 text-text-muted bg-surface-hover">
          We tried just now, and it {tracker.problem ? 'still ' : ''}didn't work.
        </div>
      )}
      {checkResult === 'failed' && (
        <div role="alert" className="mt-3 text-xs rounded-lg px-3 py-2 text-danger bg-danger/10">
          Couldn't check this item. Try again.
        </div>
      )}
      {deleteFailed && (
        <div role="alert" className="mt-3 text-xs rounded-lg px-3 py-2 text-danger bg-danger/10">{DELETE_FAILED}</div>
      )}
    </div>
  )
}
