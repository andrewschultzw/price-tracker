import type { PricedTracker, Tracker } from '../types/api';

/** The words the site uses for the same advice (client/src/lib/advice.ts). */
export function adviceLabel(tier: NonNullable<Tracker['ai_verdict_tier']>, reasonKey?: string | null): string {
  if (tier === 'BUY') return 'Good price';
  if (tier === 'WAIT') return 'High price';
  return reasonKey === 'gathering_data' ? 'Not enough history yet' : 'Usual price';
}

const CONDITIONS: Record<string, string> = { refurb: 'Refurbished', open_box: 'Open Box', warehouse: 'Warehouse' };

/** The item's price, with its label when it isn't new; or that there is none to buy at now. */
export function priceText(tracker: PricedTracker): string {
  if (tracker.price_gap) return tracker.price_gap === 'no_new_store' ? 'No new store on this item' : 'No new price at the moment';
  if (tracker.last_price === null) return '—';
  const label = CONDITIONS[tracker.price_condition ?? ''];
  return `$${tracker.last_price.toFixed(2)}${label ? ` (${label})` : ''}`;
}
