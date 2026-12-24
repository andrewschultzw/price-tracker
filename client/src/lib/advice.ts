import type { Tracker } from '../types'
import { priceNow } from './condition'
import { currencyFor, formatMoney } from './money'

export type AdviceTier = 'BUY' | 'WAIT' | 'HOLD'

/**
 * The words for the server's advice (server/src/ai/verdict.ts). HOLD is both
 * "usual price" and "not enough history yet"; the reason key tells them apart.
 */
export function adviceLabel(tier: AdviceTier, reasonKey?: string | null): string {
  if (tier === 'BUY') return 'Good price'
  if (tier === 'WAIT') return 'High price'
  return reasonKey === 'gathering_data' ? 'Not enough history yet' : 'Usual price'
}

/**
 * "Under your $60.00 target.", for the owner's own pages only: a target is
 * private, so the server never sends it to wishlist guests. Null when there
 * is no advice (out of stock, paused, failing, bought).
 */
export function targetNote(tracker: Tracker): string | null {
  const { ai_verdict_tier, threshold_price } = tracker
  const price = priceNow(tracker)
  if (!ai_verdict_tier || price == null || !threshold_price || price > threshold_price) return null
  const target = formatMoney(threshold_price, currencyFor(tracker.normalized_url ?? tracker.url))
  return `${price < threshold_price ? 'Under' : 'At'} your ${target} target.`
}
