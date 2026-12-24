// Manual mirror of server/src/db/queries.ts Tracker type. Keep in sync
// with the server's createSchema (POST /api/trackers body).
export interface TrackerCreatePayload {
  name: string;
  url: string;
  threshold_price?: number | null;
  check_interval_minutes?: number;
  css_selector?: string | null;
}

export interface Tracker {
  id: number;
  name: string;
  url: string;
  normalized_url: string | null;
  threshold_price: number | null;
  check_interval_minutes: number;
  last_price: number | null;
  ai_verdict_tier: 'BUY' | 'WAIT' | 'HOLD' | null;
  ai_verdict_reason: string | null;
  // Tells "usual price" from "not enough history yet" (both HOLD).
  ai_verdict_reason_key?: string | null;
}

/** With where the price comes from (server/src/db/counting.ts PriceSource; absent from older servers). */
export interface PricedTracker extends Tracker {
  price_condition?: 'new' | 'warehouse' | 'refurb' | 'open_box' | null;
  /** Set when there is no new price to buy at now: last_price is at most the last one read. */
  price_gap?: 'no_new_store' | 'no_new_price' | null;
}
