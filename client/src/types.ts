// Server-side tracker.status union. 'purchased' was added with the
// purchased-tracking feature — extends scheduling so purchased trackers
// stop being scraped while keeping their history intact.
export type TrackerStatus = 'active' | 'paused' | 'error' | 'blocked' | 'purchased';

// Why a seller's last check failed (server migration v23). Mirrors
// server/src/scraper/failure-kind.ts.
export type FailureKind =
  | 'listing_gone' | 'captcha' | 'blocked' | 'no_price' | 'timeout' | 'network' | 'not_allowed' | 'internal';

export type ProblemKind = FailureKind | 'unknown';

// Why a store can't be read, and whose move it is (server/src/db/problems.ts).
export interface StoreProblem {
  kind: ProblemKind;
  // With 'no_price': the link led to another shop, so nothing was read.
  left_shop?: true;
  // Waiting won't fix it: its owner is asked to do something.
  needs_you: boolean;
  // Whether we check it again by ourselves, and when (ISO 8601; null = unknown).
  retries: boolean;
  next_check_at: string | null;
}

export interface Tracker {
  id: number;
  name: string;
  url: string;
  normalized_url: string | null;
  threshold_price: number | null;
  check_interval_minutes: number;
  css_selector: string | null;
  last_price: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  status: TrackerStatus;
  created_at: string;
  updated_at: string;
  // Aggregates populated by the admin + user tracker list endpoints.
  // Optional because single-tracker endpoints (GET /trackers/:id) may not
  // include them.
  seller_count?: number;
  errored_seller_count?: number;
  // Sellers parked as 'blocked'; their message reads as an error on the card.
  blocked_seller_count?: number;
  // Sellers affirmatively out of stock (server migration v21, phase 4).
  oos_seller_count?: number;
  best_seller_url?: string | null;
  // Which prices count (server/src/db/counting.ts): 0 = only stores marked
  // New, 1 = refurbished, open-box and warehouse ones too.
  count_all_conditions?: number | null;
  // The store last_price is from: its link and label. Null with no price.
  price_url?: string | null;
  price_condition?: TrackerUrlCondition | null;
  // Set when no new store is up, in stock and priced: last_price, if any, is
  // then only the last one read (lib/condition.ts priceNow).
  price_gap?: 'no_new_store' | 'no_new_price' | null;
  price_gap_reason?: 'out_of_stock' | 'unavailable' | null;
  // The cheapest store whose price doesn't count, if it can be had now.
  uncounted?: { tracker_url_id: number; url: string; condition: TrackerUrlCondition; price: number } | null;
  // List endpoint only: why the first failing seller failed (v23).
  failure_kind?: FailureKind | null;
  // Set when none of the stores whose prices count can be read.
  problem?: StoreProblem | null;
  // How many stores need their owner, whether or not others work.
  stores_needing_you?: number;
  // Its picture, for GET /api/pictures/:id; null without one.
  picture_id?: string | null;
  // Its owner's own tags, in alphabetical order (server/src/db/tags.ts).
  tags?: string[];
  // The name its owner gave the key another app added it with; null for the owner's own items.
  added_by?: string | null;
  // Today's advice, worked out by the server when asked (server/src/db/advice.ts),
  // null when there is none to give; and the AI summary (migration v8).
  ai_verdict_tier?: 'BUY' | 'WAIT' | 'HOLD' | null;
  ai_verdict_reason?: string | null;
  ai_verdict_reason_key?: string | null;
  ai_verdict_updated_at?: number | null;
  ai_summary?: string | null;
  ai_summary_updated_at?: number | null;
  ai_signals_json?: string | null;
  ai_failure_count?: number;
  // Doorbuster mode (server migration v14). All three nullable; "active"
  // only when all three are populated AND `now` is between start and end.
  // ISO 8601 timestamps; interval is in minutes.
  doorbuster_start_at?: string | null;
  doorbuster_end_at?: string | null;
  doorbuster_interval_minutes?: number | null;
  // Wishlist toggle (server migration v16). The server stores 0/1 in SQLite;
  // the JSON response coerces to boolean at the route boundary on writes via
  // PUT /trackers/:id, but list/detail responses pass the raw 0/1 through —
  // hence the boolean | number union here. Treat truthy values as "on."
  is_wishlisted?: boolean | number;
  // Autonomous purchasing / buy-arm fields (server migration v19).
  // buy_armed: 1 when an active purchase intent exists, 0 otherwise.
  // buy_quantity: how many units to buy when the arm fires.
  buy_armed?: number;
  buy_quantity?: number;
  // Record-low alert mode (server migration v20, deal-intelligence phase 1).
  low_alert_mode?: 'all' | 'record_only' | 'off';
  // Told at this many percent below the usual price; null: off. And of any
  // drop (0/1 as is_wishlisted). Server migration v50.
  below_usual_pct?: number | null;
  any_drop?: boolean | number | null;
  // Computed by the list endpoint only: the record-low tier of an alert that
  // fired within the last 48h, for the dashboard chip. Null/absent otherwise.
  recent_low_tier?: 'low_30d' | 'low_90d' | 'low_all_time' | null;
}

// GET /api/trackers/:id/stats response (deal-intelligence phase 1).
export interface WindowStats {
  min: number | null;
  max: number | null;
  median: number | null;
  points: number;
}

export interface TrackerPriceStats {
  span_days: number;
  windows: { w30: WindowStats; w90: WindowStats; w365: WindowStats; all: WindowStats };
  suggested_threshold: number | null;
  threshold_staleness: 'stale_low' | 'stale_high' | null;
  // Days in the last 90 that cost more, about the same, or less than today;
  // null when there is no advice on today's price.
  days_compared_90d: { days: number; higher: number; same: number; lower: number } | null;
  low_alert_mode: 'all' | 'record_only' | 'off';
  // The two rules above, as they stand (AlertRulesView, server/src/db/alert-rules.ts).
  alert_rules?: {
    smallest_drop: { amount: number; pct: number };
    usual_price: number | null;
    below_usual_pct: number | null;
    below_usual_at: number | null;
    below_usual_state: 'waiting' | 'above' | 'told' | 'passed' | 'crossed' | null;
    sold_out: 'some' | 'all' | null;
  } | null;
  // Channels alerts go to that leave out the weaker ones.
  strength_limits?: { channel: string; level: 'MEDIUM' | 'HIGH' }[];
}

// Listing condition for a per-seller URL. Mirrors the server enum.
// Non-'new' values surface as a badge in the UI and a tag in alert text.
export type TrackerUrlCondition = 'new' | 'warehouse' | 'refurb' | 'open_box';

// Per-seller row (one row per URL under a tracker).
export interface TrackerUrl {
  id: number;
  tracker_id: number;
  url: string;
  position: number;
  last_price: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  status: 'active' | 'paused' | 'error' | 'blocked' | 'dormant';
  // What is wrong with it; null when nothing is, or the item isn't checked.
  problem?: StoreProblem | null;
  // 'browser_box': read by the patient browser, so Check now only asks for a check.
  fetch_via?: 'server' | 'browser_box';
  condition: TrackerUrlCondition;
  created_at: string;
  updated_at: string;
  availability?: 'unknown' | 'in_stock' | 'out_of_stock';
  availability_changed_at?: string | null;
  // The key of the page the last price was read on (the link's own key
  // before then), so a share link's store is the one it led to. '' when the
  // page couldn't be keyed.
  page_key?: string | null;
  // A changed link the patient browser hasn't read yet.
  new_link_waiting?: boolean;
}

// Changing a store's link (server/src/db/link-change.ts).
export interface NewLink { url: string; condition: TrackerUrlCondition }

export interface LinkReading {
  name: string | null;
  // Null: out of stock.
  price: number | null;
  currency: string;
  url: string;
}

export interface LinkCheck {
  // Null: the patient browser reads this store, so nothing was read yet.
  reading: LinkReading | null;
  // The item had this page before; its prices from then come back.
  was_here: boolean;
  // This store's link before a change: the history goes back to it, too.
  goes_back: boolean;
  at_target: boolean;
  // Whether prices with the chosen label count for the item.
  counts: boolean;
  // Changing it switches "count every condition" on.
  turns_on: boolean;
}

export type LinkChange =
  // `added`: put next to the old link, which stays (the patient browser's stores).
  | { changed: true; added: boolean; stores: TrackerUrl[] }
  // The page isn't what was confirmed any more: ask again.
  | { changed: false; check: LinkCheck };

// How "Check now" went at each store, by id: read now, failed, put off (the
// store asked us to slow down), or asked for (the patient browser). Left out
// when unknown.
export type StoreChecks = Record<number, 'read' | 'failed' | 'put_off' | 'asked'>;

export interface PriceRecord {
  id: number;
  tracker_id: number;
  // Nullable for legacy pre-multi-seller rows; populated for all new scrapes.
  tracker_url_id?: number | null;
  // The URL of the seller that produced this price. Nullable for pre-migration
  // rows. Used by the PriceChart to color-code per-seller lines.
  seller_url?: string | null;
  // Read before its store's link was changed: that store's link now.
  replaced_by_url?: string | null;
  // The key of the page it was read on, e.g. "shop.example/lamp".
  page_key?: string | null;
  price: number;
  currency: string;
  // The store's label now, or a removed store's when it was removed.
  condition?: TrackerUrlCondition | null;
  // Extraction strategy (v23); 'ai_fallback' marks a model-read price.
  source?: string | null;
  scraped_at: string;
}

/** What came of one pasted link (server/src/many-links/goes.ts LineState). */
export type ManyLinksState =
  | 'waiting' | 'turn' | 'reading' | 'added' | 'added_later' | 'there' | 'twice' | 'not_link'
  | 'too_long' | 'not_allowed' | 'blocked' | 'slow_limit' | 'unread' | 'not_done';

export interface ManyLinksLine {
  link: string;
  state: ManyLinksState;
  /** Why it couldn't be read. */
  why?: string;
  tracker_id?: number;
  name?: string;
  /** Null: out of stock. */
  price?: number | null;
  currency?: string;
}

/** Several links being added, or done. */
export interface ManyLinksGo {
  key: string;
  /** Null while it runs. */
  ended: 'done' | 'stopped' | 'account' | null;
  lines: ManyLinksLine[];
}

export interface ScrapeResult {
  // Absent when the page is affirmatively out of stock (outOfStock: true).
  price?: number;
  currency?: string;
  strategy?: string;
  // Product name from structured data (share-flow autofill). Optional for
  // back-compat with cached responses; null on the css-selector fast path.
  title?: string | null;
  // Back-in-stock (phase 4): the page loaded and reported itself out of
  // stock — a healthy result with no purchasable price.
  outOfStock?: boolean;
  // The patient browser reads this store, so the server didn't load the page
  // (no price yet): the first price arrives after the tracker's first check.
  browserBox?: boolean;
}

export interface User {
  id: number;
  email: string;
  display_name: string;
  role: 'admin' | 'user';
  is_active: number;
  /** True after an admin reset, until the user picks their own password (login and /auth/me). */
  must_change_password?: boolean;
  created_at: string;
  updated_at: string;
  // Only present when returned from the admin users endpoint.
  tracker_count?: number;
  /** UTC "YYYY-MM-DD HH:MM:SS" of their newest signed-in day; null if never since it was recorded. */
  last_seen_at?: string | null;
  /** Set while paused for inactivity: their trackers aren't checked until they're back. */
  paused_at?: string | null;
  /** Why: 'inactive' (90 days unused) or 'link' (they chose it from the reminder email). */
  paused_reason?: 'inactive' | 'link' | null;
}

export interface InviteCode {
  id: number;
  code: string;
  /** Null once the user who made it was deleted. */
  created_by: number | null;
  used_by: number | null;
  expires_at: string | null;
  created_at: string;
}

export interface SetupStatus {
  needsSetup: boolean;
  hasSetupToken: boolean;
}

export interface Overlap {
  count: number;
  names: string[];
  communityLow: number | null;
}

// === Bundle Tracker (server migration v9) ===

export type IneligibleReason =
  | 'no_items'
  | 'item_missing_price'
  | 'item_errored'
  | 'over_target'
  // Its items are in different currencies: their prices can't be added up.
  | 'mixed_currency';

export interface Project {
  id: number;
  user_id: number;
  name: string;
  target_total: number;
  status: 'active' | 'archived';
  created_at: string;
  updated_at: string;
}

export interface BasketMember {
  tracker_id: number;
  tracker_name: string;
  last_price: number | null;
  tracker_status: 'active' | 'paused' | 'error' | 'blocked';
  per_item_ceiling: number | null;
  position: number;
  ai_verdict_tier: 'BUY' | 'WAIT' | 'HOLD' | null;
  ai_verdict_reason: string | null;
  ai_verdict_reason_key?: string | null;
  /** Its tracker's store's currency; last_price is in it (absent from older servers: dollars). */
  currency?: string;
  /** As on Tracker: the label of the store last_price is from, and whether it can be had now. */
  price_condition?: TrackerUrlCondition | null;
  price_gap?: 'no_new_store' | 'no_new_price' | null;
}

export interface ProjectNotificationRecord {
  id: number;
  project_id: number;
  channel: string;
  basket_total: number;
  target_total: number;
  ai_commentary: string | null;
  sent_at: string;
}

export interface ProjectDetail {
  project: Project;
  members: BasketMember[];
  recent_notifications: ProjectNotificationRecord[];
}

/** Composite project verdict (deterministic, client-side derivation). */
export type CompositeVerdictTier = 'BUY' | 'WAIT' | 'HOLD';

// === Web Push (PWA notifications) ===

export interface WebPushDevice {
  id: number;
  device_label: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface SubscribePayload {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  device_label?: string;
}

// === Purchased tracking + savings rollup ===

export interface Purchase {
  id: number;
  tracker_id: number;
  tracker_url_id: number | null;
  purchase_price: number;
  quantity: number;
  first_price: number;
  purchased_at: string;
  created_at: string;
}

// API response shape for GET /api/purchases. The server aliases
// `tracker_urls.url AS seller_label`, so `seller_label` is the raw
// URL string — derive a human label client-side via `new URL(...).hostname`.
export interface PurchaseWithTracker extends Purchase {
  tracker_name: string;
  tracker_url: string;
  seller_label: string | null;
  // The store's currency: its seller's (the page read), else its tracker's.
  // Absent from an older server; purchaseCurrency (lib/money.ts) then goes
  // by the links.
  currency?: string;
}

export interface SavingsSummary {
  /** Dollars only (purchases in US stores). */
  total_saved: number;
  purchase_count: number;
  since: string | null;
  /** Dollars only, as total_saved. */
  monthly: Array<{ month: string; saved: number }>;
  /** Saved in each currency, dollars first (absent from older servers). */
  totals?: Array<{ currency: string; saved: number }>;
  /** Each currency's monthly savings (absent from older servers). */
  monthly_by_currency?: Record<string, Array<{ month: string; saved: number }>>;
}

/**
 * Computed savings for a single purchase. Mirrors the server's
 * `savingsForPurchase` helper. Clamps negatives to $0 so a buyer who
 * paid more than the first observed price doesn't show as "negative
 * savings" — the UI treats this as "no savings recorded".
 */
export function savedAmount(p: Pick<Purchase, 'first_price' | 'purchase_price' | 'quantity'>): number {
  return Math.max(0, (p.first_price - p.purchase_price) * p.quantity);
}
