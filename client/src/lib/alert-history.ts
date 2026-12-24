import type { NotificationHistoryRow } from '../api'
import { priceLabel } from './condition'

/** How an alert was sent, by the name Settings uses. */
const CHANNEL_NAMES: Record<string, string> = {
  discord: 'Discord',
  ntfy: 'ntfy',
  webhook: 'Webhook',
  email: 'Email',
  web_push: 'Browser notification',
}

export function channelName(channel: string | null): string {
  if (!channel) return 'Not recorded'
  return CHANNEL_NAMES[channel] ?? channel
}

const WHY: Record<string, string> = {
  threshold: 'At or below your target',
  low_30d: 'Lowest price in 30 days',
  low_90d: 'Lowest price in 90 days',
  low_all_time: 'Lowest price ever seen',
  back_in_stock: 'Back in stock',
}

/** Why the alert was sent: the strongest reason. */
export function alertWhy(a: Pick<NotificationHistoryRow, 'alert_type' | 'reason'>): string {
  return (a.alert_type && WHY[a.alert_type]) || a.reason || 'Price alert'
}

/** What else it was sent for, or null. */
export function alertAlso(a: Pick<NotificationHistoryRow, 'alert_type' | 'reason'>): string | null {
  return a.reason && a.reason !== alertWhy(a) ? a.reason : null
}

/** The target when the alert was sent, or null: the server stores 0 for "no target". */
export function alertTarget(a: Pick<NotificationHistoryRow, 'threshold_price'>): number | null {
  return a.threshold_price > 0 ? a.threshold_price : null
}

/** How far under the target the price was, or null when it wasn't. */
export function alertSavings(a: Pick<NotificationHistoryRow, 'threshold_price' | 'price'>): number | null {
  const target = alertTarget(a)
  if (target === null) return null
  // In whole cents: a difference that would read "$0.00" is none.
  const saved = Math.round((target - a.price) * 100) / 100
  return saved > 0 ? saved : null
}

/** Shown for an alert whose store isn't known any more. */
export const STORE_REMOVED = 'Store removed'

function host(urlOrKey: string): string | null {
  try {
    // A product key ("shop.example/p/1") has no scheme.
    return new URL(/^https?:\/\//i.test(urlOrKey) ? urlOrKey : `https://${urlOrKey}`).hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

/**
 * The store's host, without "www.": its link's, or for a store since removed
 * the page the price was read on. Null when neither is known.
 */
export function alertStore(a: Pick<NotificationHistoryRow, 'seller_url' | 'page_key'>): string | null {
  return (a.seller_url && host(a.seller_url)) || (a.page_key && host(a.page_key)) || null
}

/** When it was sent, in the viewer's time. The server's times are UTC with no zone. */
export function alertSentAt(sentAt: string): string {
  const d = new Date(/z$/i.test(sentAt) ? sentAt : sentAt.replace(' ', 'T') + 'Z')
  return Number.isNaN(d.getTime()) ? sentAt : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** What the app calls some reasons elsewhere. */
function otherWords(a: NotificationHistoryRow): string {
  if (a.alert_type === 'low_all_time') return 'record low all time'
  return a.alert_type?.startsWith('low_') ? 'record low' : ''
}

/**
 * The alerts where every word of `query` is in the item, store, reason,
 * condition or channel. In the last three it has to start a word: "low" is for record
 * lows, not every "at or below".
 */
export function searchAlerts(rows: NotificationHistoryRow[], query: string): NotificationHistoryRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    // A pasted link counts as its store; "all-time" as two words.
    .flatMap(w => (/^(https?:\/\/|www\.)/.test(w) && host(w)) || w.split('-').filter(Boolean))
  if (words.length === 0) return rows
  return rows.filter(r => {
    const names = `${r.tracker_name}\n${alertStore(r) ?? STORE_REMOVED}`.toLowerCase()
    const how = ` ${alertWhy(r)} ${alertAlso(r) ?? ''} ${otherWords(r)} ${priceLabel(r.condition) ?? ''} ${channelName(r.channel)}`.toLowerCase()
    return words.every(w => names.includes(w) || how.includes(` ${w}`))
  })
}
