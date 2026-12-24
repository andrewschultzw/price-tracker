// server/src/projects/types.ts
import type { TrackerUrlCondition } from '../db/queries.js';

export interface Project {
  id: number;
  user_id: number;
  name: string;
  target_total: number;
  status: 'active' | 'archived';
  created_at: string;
  updated_at: string;
  /** The total the user had already seen when a change to what counts brought it to the target (migration v48). */
  quiet_total?: number | null;
}

export interface ProjectTracker {
  project_id: number;
  tracker_id: number;
  per_item_ceiling: number | null;
  position: number;
  created_at: string;
}

export interface BasketMember {
  tracker_id: number;
  tracker_name: string;
  last_price: number | null;
  tracker_status: 'active' | 'paused' | 'error' | 'blocked';
  per_item_ceiling: number | null;
  position: number;
  // Surfaced for the project detail view (today's advice, db/advice.ts).
  ai_verdict_tier: 'BUY' | 'WAIT' | 'HOLD' | null;
  ai_verdict_reason: string | null;
  ai_verdict_reason_key?: string | null;
  /** Its tracker's store's currency (lib/currency.ts); last_price is in it. */
  currency: string;
  /** The label of the store last_price is from; null with no price. */
  price_condition: TrackerUrlCondition | null;
  /** Set when last_price isn't one to buy at now (db/counting.ts PriceSource). */
  price_gap: 'no_new_store' | 'no_new_price' | null;
}

export type IneligibleReason =
  | 'no_items'
  | 'item_missing_price'
  | 'item_errored'
  | 'over_target'
  // Its items are in different currencies: their prices can't be added up.
  | 'mixed_currency';

export interface BasketState {
  /**
   * The currency of total and target_total: every item's. Null when the
   * items are in different currencies (then total is null too).
   */
  currency: string | null;
  total: number | null;
  target_total: number;
  item_count: number;
  items_with_price: number;
  items_below_ceiling: number;
  eligible: boolean;
  ineligible_reason: IneligibleReason | null;
}
