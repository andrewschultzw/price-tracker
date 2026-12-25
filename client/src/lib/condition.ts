import type { Tracker, TrackerUrlCondition } from '../types'
import { currencyFor, formatMoney } from './money'

export const CONDITION_LABELS: Record<TrackerUrlCondition, string> = {
  new: 'New',
  warehouse: 'Warehouse',
  refurb: 'Refurbished',
  open_box: 'Open Box',
}

/** The same, as choices to pick from: each says what it means. */
export const CONDITION_CHOICES: { value: TrackerUrlCondition; label: string }[] = [
  { value: 'new', label: 'New' },
  { value: 'open_box', label: 'Open box: opened or returned, hardly used' },
  { value: 'refurb', label: 'Refurbished: used, then checked and repaired' },
  { value: 'warehouse', label: 'Warehouse: returned or used, sold by Amazon' },
]

/** The label a price is shown with: none for a new one, or when it isn't known. */
export function priceLabel(condition: TrackerUrlCondition | null | undefined): string | null {
  return condition && condition !== 'new' ? CONDITION_LABELS[condition] : null
}

/**
 * Whether prices of this condition count for the item: the server's rule
 * (server/src/db/counting.ts). A reading with no condition counts as new.
 */
export function conditionCounts(
  tracker: Pick<Tracker, 'count_all_conditions'>,
  condition: TrackerUrlCondition | null | undefined,
): boolean {
  return (condition ?? 'new') === 'new' || !!tracker.count_all_conditions
}

/**
 * The item's price if it can be had now. Null while no new store that counts
 * is up and in stock: last_price is then only the last one read, so it is no
 * deal, saving or price to sort by.
 */
export function priceNow(tracker: Pick<Tracker, 'last_price' | 'price_gap'>): number | null {
  return tracker.price_gap ? null : tracker.last_price
}

/** Shown where the price would be; null when there is one. */
export function noPriceTitle(gap: Tracker['price_gap']): string | null {
  if (!gap) return null
  return gap === 'no_new_store' ? 'No new store on this item' : 'No new price at the moment'
}

/** Why, and the last new price read; null when there is a price. */
export function noNewPriceReason(tracker: Tracker): string | null {
  if (!tracker.price_gap) return null
  if (tracker.price_gap === 'no_new_store') return 'Only prices from stores marked New count.'
  const last = tracker.last_price === null
    ? ''
    : ` The last new price was ${formatMoney(tracker.last_price, currencyFor(tracker.normalized_url ?? tracker.url))}.`
  // Not checked yet, or never read: the same to the user.
  if (tracker.price_gap_reason !== 'out_of_stock' && !last) return 'No store marked New has given a price yet.'
  return `${tracker.price_gap_reason === 'out_of_stock' ? "It's out of stock new." : "The new price can't be read right now."}${last}`
}
