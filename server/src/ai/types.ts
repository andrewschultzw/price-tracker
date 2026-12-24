// server/src/ai/types.ts

export type VerdictTier = 'BUY' | 'WAIT' | 'HOLD';

export type ReasonKey = 'gathering_data' | 'below_usual' | 'at_usual' | 'above_usual';

export interface Verdict {
  tier: VerdictTier;
  reasonKey: ReasonKey;
  /** One or two plain sentences, shown beside the label (wishlist guests see it too). */
  reason: string;
  /** What the price was judged against; null while still gathering prices. */
  usualPrice: number | null;
}

export interface PriceObservation {
  price: number;
  recorded_at: number; // unix ms
}

export interface Signals {
  // The ISO 4217 currency every price here is in (the tracker's store,
  // lib/currency.ts). Absent on signals stored before it: dollars.
  currency?: string;

  // The item's usual price (ai/verdict.ts), null while still gathering
  // prices. Absent on signals stored before advice was judged against it.
  usual_price?: number | null;

  // data sufficiency
  data_days: number;
  data_points: number;

  // price position
  current_price: number;
  all_time_low: number;
  all_time_high: number;
  current_percentile: number;

  // window comparisons (ratios; 1.0 = at the window low)
  vs_30d_low: number;
  vs_90d_low: number;
  vs_all_time_low: number;
  vs_all_time_high: number;

  // recency
  days_since_all_time_low: number; // always present because all_time_low is guaranteed to exist in the history
  days_at_current_or_lower: number;

  // dwell
  times_at_or_below_current: number;
  avg_dwell_days_at_low: number | null;

  // direction
  trend_30d: 'falling' | 'flat' | 'rising';
  consecutive_drops: number;

  // user-relative
  threshold: number | null;
  pct_below_threshold: number | null;

  // cohort (existing community-low feature)
  community_low: number | null;
  vs_community_low: number | null;
}

export type AIGenerationCategory =
  | 'timeout'
  | 'rate_limit'
  | 'api_error'
  | 'validation_error'
  | 'refusal'
  | 'kill_switch';

export class AIGenerationError extends Error {
  constructor(
    public category: AIGenerationCategory,
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = 'AIGenerationError';
  }
}
