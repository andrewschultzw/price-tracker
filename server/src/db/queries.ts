import { getDb } from './connection.js';
import { normalizeTrackerUrl, canonicalSellerUrl, publicProductKey, isShortLinkUrl } from '../lib/normalize-url.js';
import { publicSourceSql, STRUCTURED_PRICE_SOURCES } from '../lib/public-sources.js';
import { untitledSlug } from '../lib/public-name.js';
import { currencyFor } from '../lib/currency.js';
import { COUNTED_READING, getAdvice } from './advice.js';
import { OWNER_RUNS_SQL } from './owner-runs.js';
import { alertCountsSql, knownSoldOut, labelCountsSql, sameProductSql, priceSources, readingCountsSql, storeCounts, storeCountsSql, trackerAggregates, type PriceSource } from './counting.js';
import { alertRulesResumed } from './alert-rules.js';
import { noteOwnTarget, noteReplacedStore } from './app-adds.js';
import { isPrivateItemId, ofPublicItemSql, publicItemSql } from './private-items.js';
import type { NewReason } from '../alerts/rules.js';
import { slugRedirectKey } from '../crypto/settings-crypto.js';
import { randomBytes, createHash } from 'crypto';
import { logger } from '../logger.js';
import type { FailureKind } from '../scraper/failure-kind.js';
import {
  isBlockedRetailerHost,
  RETAILER_BLOCKED_ERROR_MESSAGE,
} from '../scraper/blocked-retailers.js';

export interface Tracker {
  id: number;
  name: string;
  url: string;
  normalized_url: string | null;
  threshold_price: number | null;
  check_interval_minutes: number;
  // Fixed per-tracker random offset (minutes) added to check_interval when
  // deciding if a seller is due. Populated at createTracker time; never
  // mutated. Spreads scheduled checks so a batch of same-interval trackers
  // doesn't all fire in the same minute.
  jitter_minutes: number;
  css_selector: string | null;
  last_price: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  // 'blocked' means the retailer's WAF blanket-blocks our egress IP
  // (Akamai 403 / Cloudflare bot-mitigation) — distinct from 'error'
  // because retries won't help. The scheduler skips blocked sellers.
  // 'purchased' is a tracker-level state set by the purchase-log feature;
  // the scheduler excludes it from scrape candidates (see getDueTrackerUrls).
  status: 'active' | 'paused' | 'error' | 'blocked' | 'purchased';
  created_at: string;
  updated_at: string;
  user_id: number | null;
  // AI Buyer's Assistant fields (migration v8)
  ai_verdict_tier: 'BUY' | 'WAIT' | 'HOLD' | null;
  ai_verdict_reason: string | null;
  ai_verdict_reason_key: string | null;
  ai_verdict_updated_at: number | null;
  ai_summary: string | null;
  ai_summary_updated_at: number | null;
  ai_signals_json: string | null;
  ai_failure_count: number;
  // Doorbuster mode (migration v14). All three are nullable; the feature is
  // only "on" when all three are set. When `now` is between start and end,
  // the scheduler uses doorbuster_interval_minutes instead of
  // check_interval_minutes (+jitter). See isDoorbusterActive().
  doorbuster_start_at: string | null;
  doorbuster_end_at: string | null;
  doorbuster_interval_minutes: number | null;
  // Wishlist (migration v16). Stored as INTEGER 0/1 in SQLite; the route
  // layer coerces to/from boolean at the API boundary. Default 0 = "not on
  // wishlist" so existing trackers stay private until explicitly toggled.
  is_wishlisted: number;
  // Record-low alert mode (migration v20, deal-intelligence phase 1).
  // 'all' fires 30d/90d/all-time record-low alerts; 'record_only' fires only
  // all-time lows; 'off' disables record-low alerts (threshold alerts
  // unaffected). Record-low alerts are the one alert class that fires even
  // when threshold_price is null.
  low_alert_mode: 'all' | 'record_only' | 'off';
  // Autonomous purchasing (migration v19). buy_armed=1 opts the tracker into
  // the buy-on-trigger flow; buy_quantity sets the qty pre-loaded into the
  // Amazon cart. Both stored as INTEGER; buy_armed coerced to/from boolean at
  // the API boundary (same pattern as is_wishlisted).
  buy_armed: number;     // 0/1 — opt-in to the buy-on-trigger flow
  buy_quantity: number;  // qty to pre-load into the Amazon cart
  // Which stores' prices count (migration v48; db/counting.ts): 0 = only
  // those labelled new, 1 = every condition. NULL only until the next start,
  // on an item an older build added; it counts as 0.
  count_all_conditions: number | null;
  // Two more alert rules (migration v50; alerts/rules.ts): tell the owner at
  // this many percent below the usual price, and (0/1) at any drop. NULL: off.
  below_usual_pct: number | null;
  any_drop: number | null;
  // The app key that added it (migration v53); NULL for all others. Such an
  // item is private for life (db/private-items.ts).
  app_key_id: number | null;
}

/**
 * True when `now` is inside the configured doorbuster window for this tracker.
 * All three of doorbuster_start_at / _end_at / _interval_minutes must be set;
 * otherwise the feature is OFF for this tracker. The route layer guarantees
 * the all-or-nothing invariant on writes; this helper is a final safety net
 * for partially-populated rows (legacy or hand-edited DB state).
 */
export function isDoorbusterActive(tracker: Tracker, now: Date = new Date()): boolean {
  if (!tracker.doorbuster_start_at || !tracker.doorbuster_end_at || !tracker.doorbuster_interval_minutes) {
    return false;
  }
  const start = new Date(tracker.doorbuster_start_at);
  const end = new Date(tracker.doorbuster_end_at);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return false;
  return now >= start && now <= end;
}

/**
 * Compute a jitter offset for a tracker with the given check interval.
 * Formula: uniform random integer in [0, min(floor(interval/6), 30)].
 * Proportional at small intervals (10-min interval → 0-1 min jitter);
 * capped at 30 min for long intervals so "check every 6h" doesn't become
 * "check every 7h". Pure function so it's trivially testable.
 *
 * Kept in sync with the v5 migration backfill in migrations.ts.
 */
export function computeJitterMinutes(intervalMinutes: number): number {
  const cap = Math.min(Math.floor(intervalMinutes / 6), 30);
  if (cap <= 0) return 0;
  return Math.floor(Math.random() * (cap + 1));
}

// Listing condition for a per-seller URL. Non-'new' values cause alert
// messages to append a tag (e.g. "$239 (Warehouse)") so users can tell at
// a glance whether the winning price was a refurb / open-box / warehouse
// listing rather than a fresh-from-the-factory unit.
export type TrackerUrlCondition = 'new' | 'warehouse' | 'refurb' | 'open_box';

// Per-seller row. Each tracker has >= 1 tracker_urls rows; position=0 is
// the primary (drives trackers.url and category grouping).
export interface TrackerUrl {
  id: number;
  tracker_id: number;
  url: string;
  position: number;
  last_price: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  pending_confirmation_price: number | null;
  pending_confirmation_at: string | null;
  // 'blocked' means the retailer's WAF blanket-blocks our egress IP.
  // See Tracker.status for the same enum on the parent table.
  // 'dormant' (v23): repeatedly failing or listing gone; retried on the
  // 1/3/7-day backoff in next_retry_at rather than every interval.
  // 'paused' is legacy (v23 migrated it away; nothing writes it now).
  status: 'active' | 'paused' | 'error' | 'blocked' | 'dormant';
  dormant_step: number;
  next_retry_at: string | null;
  failure_kind: FailureKind | null;
  ai_fallback_day: string | null;
  ai_fallback_count: number;
  condition: TrackerUrlCondition;
  // Back-in-stock (migration v21). Positive-signal state machine; 'unknown'
  // never fires transitions.
  availability: 'unknown' | 'in_stock' | 'out_of_stock';
  availability_changed_at: string | null;
  // The price the user had already seen when this store started to count
  // (migration v48; db/condition-changes.ts), or null.
  quiet_price?: number | null;
  // Which path checks this seller (migration v26): the server's own
  // Chromium, or the patient browser box (scheduler/browser-box.ts).
  fetch_via: 'server' | 'browser_box';
  // The key of the page its last price was read on (migration v37); '' when
  // that read couldn't name its page. Its currency's store.
  page_key?: string | null;
  created_at: string;
  updated_at: string;
}

// Returned by the admin/user tracker list API so the client can show per-
// tracker aggregates (seller count, errored seller count, best seller) in
// one round-trip instead of fetching tracker_urls separately.
export interface TrackerWithSellerSummary extends Tracker {
  seller_count: number;
  errored_seller_count: number;
  // Sellers parked as 'blocked' (a store WAF). The card shows a block
  // message as an error even when the tracker itself is still active.
  blocked_seller_count: number;
  // Sellers affirmatively out of stock (phase 4). Card shows an OOS chip
  // when EVERY seller is out of stock.
  oos_seller_count: number;
  // The seller currently offering the lowest price that counts (db/counting.ts).
  // Drives the dashboard card's "@ seller" indicator.
  best_seller_url: string | null;
  // Why the first failing seller (by position) failed; null when none is
  // failing. Drives the group-by-cause badges in the dashboard's Errors view.
  failure_kind: FailureKind | null;
}

export interface PriceRecord {
  id: number;
  tracker_id: number;
  tracker_url_id: number | null;
  price: number;
  currency: string;
  // Extraction strategy (v23); 'ai_fallback' marks a model-read price.
  source: string | null;
  scraped_at: string;
  // A removed store's label (migration v48); null while the store exists.
  condition?: TrackerUrlCondition | null;
  // The link it was read on, if that was changed since (replaced_links, migration v49).
  replaced_link?: number | null;
}

export interface NotificationRecord {
  id: number;
  tracker_id: number;
  tracker_url_id: number | null;
  price: number;
  threshold_price: number;
  sent_at: string;
  channel: string | null;
  // The store's label when the alert was sent (migration v48).
  condition?: TrackerUrlCondition | null;
  // The newer rules it was sent for, as JSON (schema.ts; migration v50). Null: not for these.
  newer_rules?: string | null;
}

export interface NotificationHistoryRow extends NotificationRecord {
  tracker_name: string;
  tracker_url: string;
  // URL of the specific seller that triggered the alert, if known.
  // (Historical pre-migration rows may have this null.)
  seller_url: string | null;
  /** The alert's price's store's currency (lib/currency.ts). */
  currency: string;
  /** Why it was sent, for the newer rules (alerts/rules.ts); null when for none of them. */
  reason: string | null;
}

// --- Purchases (migration v18) ---

// One row per purchase event. Many-to-one with trackers. `first_price`
// snapshots the earliest observed price at purchase time so savings stay
// stable even if price_history is pruned later. `tracker_url_id` is
// nullable because deleting a seller (ON DELETE SET NULL) shouldn't lose
// the purchase record.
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

// Used by the admin /purchased list view — joins the tracker row so the
// UI can show product name + URL without a second round-trip.
export interface PurchaseWithTracker extends Purchase {
  tracker_name: string;
  tracker_url: string;
  seller_label: string | null;
  /** The store's currency (lib/currency.ts): its seller's, else its tracker's. */
  currency: string;
}

/**
 * The currency of a seller's or tracker's prices: the store of the page its
 * price was read on (a seller's page_key) or its key (a tracker's
 * normalized_url), so a share link counts as the store it led to; else its
 * link as typed.
 */
export function storeCurrency(key: string | null | undefined, url: string | null | undefined): string {
  return currencyFor(key || url);
}

/** A tracker's currency (storeCurrency of its key, else its link); USD if there's no such tracker. */
function currencyOfTracker(trackerId: number): string {
  const t = getDb().prepare('SELECT url, normalized_url FROM trackers WHERE id = ?').get(trackerId) as
    | { url: string; normalized_url: string | null }
    | undefined;
  return t ? storeCurrency(t.normalized_url, t.url) : 'USD';
}

/**
 * `tc`: each of a user's trackers (binds the user id) with its currency,
 * worked out once per tracker, never per price row: store_currency() parses
 * a URL in JS, and the dashboard queries read every price row a user has
 * (about 4x slower per row, review of #174). MATERIALIZED so SQLite can't
 * fold it back into the join and call it per row again.
 */
const USER_TRACKER_CURRENCIES = `WITH tc AS MATERIALIZED (
      SELECT id, store_currency(COALESCE(NULLIF(normalized_url, ''), url)) AS cur FROM trackers WHERE user_id = ?
    )`;

// Caller-supplied fields when logging a purchase. The route layer fills
// in `purchase_price` from tracker.last_price if omitted; `purchased_at`
// defaults to now; `quantity` defaults to 1; `tracker_url_id` is optional.
export interface PurchaseInput {
  purchase_price: number;
  quantity?: number;
  purchased_at?: string;
  tracker_url_id?: number | null;
}

// Savings rollup. `since` is the earliest purchased_at (or null
// when there are no purchases yet). `monthly` is sorted oldest-first.
export interface SavingsSummary {
  /** Dollars saved on purchases in US stores (older readers show this). */
  total_saved: number;
  purchase_count: number;
  since: string | null;
  /** Dollars only, as total_saved. */
  monthly: Array<{ month: string; saved: number }>;
  /**
   * Saved in each currency, never added across them: dollars first, then
   * the largest. A purchase's currency is its seller's store's, else its
   * tracker's (as listPurchases).
   */
  totals: Array<{ currency: string; saved: number }>;
  /** The monthly savings of each currency in `totals`, months ascending. */
  monthly_by_currency: Record<string, Array<{ month: string; saved: number }>>;
}

// Per-purchase savings, clamped at $0 so paying ABOVE first_price doesn't
// produce negative savings on the rollup. Quantity scales the delta.
export function savingsForPurchase(
  p: Pick<Purchase, 'first_price' | 'purchase_price' | 'quantity'>,
): number {
  return Math.max(0, (p.first_price - p.purchase_price) * p.quantity);
}

// --- Trackers ---

export function getAllTrackers(userId: number): TrackerWithSellerSummary[] {
  // Single query returns tracker row + aggregated per-seller stats so the
  // Dashboard never needs a second round-trip for seller counts or the
  // "best seller" indicator.
  return getDb().prepare(`
    SELECT
      t.*,
      COALESCE(agg.seller_count, 0) as seller_count,
      COALESCE(agg.errored_seller_count, 0) as errored_seller_count,
      COALESCE(agg.blocked_seller_count, 0) as blocked_seller_count,
      COALESCE(agg.oos_seller_count, 0) as oos_seller_count,
      best.url as best_seller_url,
      (SELECT fk.failure_kind FROM tracker_urls fk
        WHERE fk.tracker_id = t.id AND fk.failure_kind IS NOT NULL
        ORDER BY fk.position LIMIT 1) as failure_kind
    FROM trackers t
    LEFT JOIN (
      SELECT
        tracker_id,
        COUNT(*) as seller_count,
        SUM(CASE WHEN status IN ('error', 'dormant') OR (last_error IS NOT NULL AND consecutive_failures > 0) THEN 1 ELSE 0 END) as errored_seller_count,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked_seller_count,
        SUM(CASE WHEN availability = 'out_of_stock' THEN 1 ELSE 0 END) as oos_seller_count
      FROM tracker_urls
      GROUP BY tracker_id
    ) agg ON agg.tracker_id = t.id
    LEFT JOIN (
      -- Pick the seller with the lowest current last_price per tracker;
      -- ties broken by position (primary wins). ROW_NUMBER window function
      -- gives deterministic selection. Sellers in the tracker's currency only,
      -- as its last_price (refreshTrackerAggregates). This user's only.
      SELECT tracker_id, url FROM (
        SELECT tu.tracker_id, tu.url,
          ROW_NUMBER() OVER (PARTITION BY tu.tracker_id ORDER BY tu.last_price ASC, tu.position ASC) as rn
        FROM tracker_urls tu JOIN trackers t ON t.id = tu.tracker_id
        WHERE tu.last_price IS NOT NULL AND t.user_id = ? AND ${storeCountsSql('tu', 't')}
          AND store_currency(COALESCE(NULLIF(tu.page_key, ''), tu.url)) = store_currency(COALESCE(NULLIF(t.normalized_url, ''), t.url))
      ) WHERE rn = 1
    ) best ON best.tracker_id = t.id
    WHERE t.user_id = ?
    ORDER BY t.created_at DESC
  `).all(userId, userId) as TrackerWithSellerSummary[];
}

export function getTrackerById(id: number, userId?: number): Tracker | undefined {
  if (userId !== undefined) {
    return getDb().prepare('SELECT * FROM trackers WHERE id = ? AND user_id = ?').get(id, userId) as Tracker | undefined;
  }
  return getDb().prepare('SELECT * FROM trackers WHERE id = ?').get(id) as Tracker | undefined;
}

/**
 * Create a tracker with its primary seller URL in one transaction. The
 * primary URL is also stored on the trackers row itself so existing
 * frontend code that reads `tracker.url` (category grouping, favicons)
 * keeps working.
 */
export function createTracker(data: {
  name: string;
  url: string;
  threshold_price?: number | null;
  check_interval_minutes?: number;
  css_selector?: string | null;
  user_id: number;
  /** The primary seller's condition (default 'new'). */
  condition?: TrackerUrlCondition;
  /** Added with this app key: the item is private for life (db/private-items.ts). */
  app_key_id?: number | null;
}): Tracker {
  const db = getDb();
  const interval = data.check_interval_minutes ?? 360;
  const condition = data.condition ?? 'new';
  // Amazon product links are stored in their canonical /dp/<ASIN> form.
  const url = canonicalSellerUrl(data.url);
  const normalizedUrl = normalizeTrackerUrl(url);
  const tracker = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO trackers (name, url, normalized_url, threshold_price, check_interval_minutes, jitter_minutes, css_selector, user_id, count_all_conditions, app_key_id)
      VALUES (@name, @url, @normalized_url, @threshold_price, @check_interval_minutes, @jitter_minutes, @css_selector, @user_id, @count_all_conditions, @app_key_id)
    `).run({
      name: data.name,
      url,
      normalized_url: normalizedUrl,
      threshold_price: data.threshold_price ?? null,
      check_interval_minutes: interval,
      jitter_minutes: computeJitterMinutes(interval),
      css_selector: data.css_selector ?? null,
      user_id: data.user_id,
      // Added as refurbished, open-box or warehouse: that is what it is, and
      // it would have no price otherwise.
      count_all_conditions: condition === 'new' ? 0 : 1,
      app_key_id: data.app_key_id ?? null,
    });
    const trackerId = Number(result.lastInsertRowid);
    // Known-blocked retailer host? Mark the seller (and via aggregation,
    // the tracker) as 'blocked' on insert so the UI shows the right state
    // immediately rather than failing through 3 cron ticks first.
    // page_key: the seller's own URL's key until a scrape reads a price
    // from the page it actually loads (cron).
    if (isBlockedRetailerHost(url)) {
      db.prepare(
        `INSERT INTO tracker_urls (tracker_id, url, position, condition, status, last_error, page_key)
         VALUES (?, ?, 0, ?, 'blocked', ?, ?)`,
      ).run(trackerId, url, condition, RETAILER_BLOCKED_ERROR_MESSAGE, normalizedUrl);
    } else {
      db.prepare(`INSERT INTO tracker_urls (tracker_id, url, position, condition, page_key) VALUES (?, ?, 0, ?, ?)`)
        .run(trackerId, url, condition, normalizedUrl);
    }
    return getTrackerById(trackerId, data.user_id)!;
  })();

  // Roll the (possibly 'blocked') seller status up to the tracker row.
  // No-op when the seller is 'active' (the trackers row's defaults match
  // the aggregate output); needed when the seller landed as 'blocked'.
  refreshTrackerAggregates(tracker.id);

  // Best-effort: also make sure the product has a public page (named only
  // by a scraped title later, never by this tracker's name). Wrapped in
  // try/catch so a page failure never breaks tracker creation.
  if (normalizedUrl) {
    try {
      createSlugForUrl(normalizedUrl, tracker.id);
    } catch (err) {
      logger.warn({ err, normalizedUrl }, 'Failed to create public_product_slug at tracker creation');
    }
  }
  return tracker;
}

export function updateTracker(id: number, data: Partial<{
  name: string;
  threshold_price: number | null;
  check_interval_minutes: number;
  css_selector: string | null;
  last_price: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  status: string;
  // Doorbuster mode — see migration v14 + isDoorbusterActive(). Pass `null`
  // to clear (the dynamic SET below treats null as "set to NULL", undefined
  // as "leave alone"). The three fields are atomic at the route layer.
  doorbuster_start_at: string | null;
  doorbuster_end_at: string | null;
  doorbuster_interval_minutes: number | null;
  // Wishlist toggle (migration v16). Stored as 0/1; boolean coerced to int
  // by callers (Number(boolean) === 0|1 works for both directions). Primary
  // mutation path is the dedicated PATCH at /api/wishlist/items/:id.
  is_wishlisted: number;
  // Autonomous purchasing toggle (migration v19). Stored as 0/1; boolean
  // coerced to int by callers. buy_quantity is a plain integer (min 1).
  buy_armed: number;
  buy_quantity: number;
  // Record-low alert mode (migration v20); zod-validated at the route layer.
  low_alert_mode: string;
}>, userId?: number): Tracker | undefined {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }

  if (fields.length === 0) return getTrackerById(id, userId);

  fields.push("updated_at = datetime('now')");

  let where = 'WHERE id = @id';
  if (userId !== undefined) {
    where += ' AND user_id = @userId';
    values.userId = userId;
  }

  // Another target: the user is choosing prices to hear about afresh, so
  // nothing already seen stays quiet (db/condition-changes.ts).
  if (data.threshold_price !== undefined) {
    getDb().prepare(`
      UPDATE tracker_urls SET quiet_price = NULL
      WHERE quiet_price IS NOT NULL AND tracker_id IN (
        SELECT t.id FROM trackers t WHERE t.id = @id AND t.threshold_price IS NOT @threshold_price
          ${userId !== undefined ? 'AND t.user_id = @userId' : ''})
    `).run(userId !== undefined
      ? { id, threshold_price: data.threshold_price, userId }
      : { id, threshold_price: data.threshold_price });
  }

  if (data.threshold_price !== undefined && (userId === undefined || getTrackerById(id, userId))) noteOwnTarget(id, data.threshold_price);

  if (data.status === 'active') {
    const was = getTrackerById(id, userId)?.status;
    if (was === 'paused' || was === 'purchased') alertRulesResumed({ trackerId: id });
  }

  // No `url`: a tracker's link is its primary seller's (PUT /api/trackers/:id
  // refuses one), so it can't drift from the seller the scheduler scrapes.
  getDb().prepare(`UPDATE trackers SET ${fields.join(', ')} ${where}`).run(values);
  return getTrackerById(id, userId);
}

export function deleteTracker(id: number, userId: number): boolean {
  const result = getDb().prepare('DELETE FROM trackers WHERE id = ? AND user_id = ?').run(id, userId);
  return result.changes > 0;
}

export function getDueTrackers(): Tracker[] {
  // The CASE expression switches between the doorbuster cadence and the
  // normal (interval + jitter) cadence based on whether `now` falls inside
  // the configured doorbuster window. All three doorbuster fields must be
  // set for the accelerated path to apply; otherwise we fall through to the
  // existing scheduling behavior unchanged.
  return getDb().prepare(`
    SELECT * FROM trackers
    WHERE status = 'active'
    AND (
      last_checked_at IS NULL
      OR datetime(
           last_checked_at,
           '+' || CASE
             WHEN doorbuster_interval_minutes IS NOT NULL
               AND doorbuster_start_at IS NOT NULL
               AND doorbuster_end_at IS NOT NULL
               AND datetime('now') BETWEEN datetime(doorbuster_start_at) AND datetime(doorbuster_end_at)
             THEN doorbuster_interval_minutes
             ELSE (check_interval_minutes + jitter_minutes)
           END || ' minutes'
         ) <= datetime('now')
    )
  `).all() as Tracker[];
}

// --- Tracker URLs (sellers) ---

export { OWNER_RUNS_SQL };

export interface DueTrackerUrl extends TrackerUrl {
  tracker_check_interval_minutes: number;
  tracker_user_id: number | null;
}

/**
 * Why a tracker owner's checks are held, or null when they run: 'deactivated'
 * (an admin turned the account off) or 'paused' (inactive, v46). The same
 * rule as OWNER_RUNS_SQL, for one owner; no owner, or one since deleted, runs.
 */
export function ownerCheckHold(userId: number | null): 'deactivated' | 'paused' | null {
  if (userId === null) return null;
  const row = getDb().prepare('SELECT is_active, paused_at FROM users WHERE id = ?').get(userId) as
    { is_active: number; paused_at: string | null } | undefined;
  if (!row) return null;
  if (!row.is_active) return 'deactivated';
  return row.paused_at !== null ? 'paused' : null;
}

/**
 * Find all seller rows that are due for a check. The parent tracker must not
 * be paused (Andy's manual pause, never auto-retried) or purchased, and its
 * owner must not be deactivated or paused for inactivity (OWNER_RUNS_SQL).
 * Then:
 *   - active / error sellers are due when never scraped or when
 *     check_interval_minutes (+ jitter, or the doorbuster interval) has
 *     passed since the last check;
 *   - dormant sellers are due once next_retry_at has passed (the 1/3/7-day
 *     backoff set by the scheduler);
 *   - blocked sellers (retailer WAF) and legacy 'paused' sellers never are.
 *     Manual "Check Now" still reaches all of them.
 */
export function getDueTrackerUrls(): DueTrackerUrl[] {
  // Per-seller cadence inherits from the parent tracker. When the parent's
  // doorbuster window is active and all three doorbuster fields are set,
  // every seller under it accelerates to the doorbuster interval. Outside
  // the window we fall through to the existing (interval + jitter)
  // behavior, byte-for-byte unchanged.
  return getDb().prepare(`
    SELECT tu.*,
           t.check_interval_minutes as tracker_check_interval_minutes,
           t.user_id as tracker_user_id
    FROM tracker_urls tu
    INNER JOIN trackers t ON t.id = tu.tracker_id
    WHERE t.status NOT IN ('paused', 'purchased')
    AND ${OWNER_RUNS_SQL}
    -- Patient-browser sellers are planned by scheduler/browser-box.ts.
    AND tu.fetch_via = 'server'
    AND (
      (tu.status = 'dormant'
        AND (tu.next_retry_at IS NULL OR datetime(tu.next_retry_at) <= datetime('now')))
      OR (tu.status IN ('active', 'error') AND (
      tu.last_checked_at IS NULL
      OR datetime(
           tu.last_checked_at,
           '+' || CASE
             WHEN t.doorbuster_interval_minutes IS NOT NULL
               AND t.doorbuster_start_at IS NOT NULL
               AND t.doorbuster_end_at IS NOT NULL
               AND datetime('now') BETWEEN datetime(t.doorbuster_start_at) AND datetime(t.doorbuster_end_at)
             THEN t.doorbuster_interval_minutes
             ELSE (t.check_interval_minutes + t.jitter_minutes)
           END || ' minutes'
         ) <= datetime('now')
      ))
    )
  `).all() as DueTrackerUrl[];
}

/**
 * Claim one AI price-extraction call for a seller under the per-UTC-day cap.
 * A single UPDATE, so two concurrent checks can't both take the last slot.
 * Returns false when today's cap is spent (or the seller is gone).
 */
export function reserveAiFallbackCall(sellerId: number, cap: number): boolean {
  if (cap <= 0) return false;
  const day = new Date().toISOString().slice(0, 10);
  const result = getDb().prepare(`
    UPDATE tracker_urls
       SET ai_fallback_count = CASE WHEN ai_fallback_day = @day THEN ai_fallback_count + 1 ELSE 1 END,
           ai_fallback_day = @day
     WHERE id = @id
       AND (ai_fallback_day IS NULL OR ai_fallback_day <> @day OR ai_fallback_count < @cap)
  `).run({ id: sellerId, day, cap });
  return result.changes === 1;
}

export function getTrackerUrlById(id: number): TrackerUrl | undefined {
  return getDb().prepare('SELECT * FROM tracker_urls WHERE id = ?').get(id) as TrackerUrl | undefined;
}

export function getTrackerUrlsForTracker(trackerId: number): TrackerUrl[] {
  return getDb().prepare(
    'SELECT * FROM tracker_urls WHERE tracker_id = ? ORDER BY position ASC',
  ).all(trackerId) as TrackerUrl[];
}

/**
 * Return the last `limit` non-null prices recorded for a single seller,
 * most-recent first. Used by the plausibility guard to compute a
 * trailing median for the suspiciousness check. Excludes rows from
 * other sellers on the same tracker — different sellers have different
 * pricing baselines and shouldn't pollute each other's median.
 */
/**
 * True when the seller has at least one positive price that did NOT come
 * from the AI fallback. Rows from before price_history.source existed
 * (NULL) were all deterministic reads.
 */
export function hasDeterministicPriceForSeller(sellerId: number): boolean {
  return !!getDb().prepare(
    `SELECT 1 FROM price_history
      WHERE tracker_url_id = ? AND price > 0 AND (source IS NULL OR source <> 'ai_fallback')
      LIMIT 1`,
  ).get(sellerId);
}

/**
 * The seller's newest positive price read from the product's own structured
 * data (STRUCTURED_PRICE_SOURCES), or undefined if it never had one. A row
 * with no source (pre-v23) never counts: it could be any strategy. Nor
 * does a read that couldn't name its page (page_key ''): its JSON-LD may be
 * another page's. Rows from any other page of the seller do count, so a
 * soft-404 that redirects (to a category page, say) is still compared with
 * the product's price. Newest by scraped_at, then by id (scraped_at is
 * second-precision). Held reads have their own source names, so they never
 * become the baseline.
 */
export function getStructuredBaselineForSeller(sellerId: number): { price: number; scraped_at: string } | undefined {
  return getDb().prepare(
    `SELECT price, scraped_at FROM price_history
      WHERE tracker_url_id = ? AND price > 0 AND (page_key IS NULL OR page_key <> '')
        AND source IN (${STRUCTURED_PRICE_SOURCES.map(() => '?').join(', ')})
      ORDER BY scraped_at DESC, id DESC
      LIMIT 1`,
  ).get(sellerId, ...STRUCTURED_PRICE_SOURCES) as { price: number; scraped_at: string } | undefined;
}

export function getRecentSuccessfulPricesForSeller(
  sellerId: number,
  limit: number,
): number[] {
  const rows = getDb()
    .prepare(
      // `id DESC` is a tiebreaker: scraped_at is second-precision and a
      // manual "Check Now" colliding with a scheduled tick can produce
      // ties. Without the tiebreaker the alert path's `recentPrices.slice(1)`
      // baseline computation could non-deterministically discard the wrong row.
      'SELECT price FROM price_history WHERE tracker_url_id = ? AND price > 0 ORDER BY scraped_at DESC, id DESC LIMIT ?',
    )
    .all(sellerId, limit) as { price: number }[];
  return rows.map(r => r.price);
}

/**
 * Return every seller currently flagged as awaiting a confirmation
 * scrape. Called at scheduler start to re-enqueue confirmations whose
 * in-process setTimeout was lost on restart.
 */
export function getSellersWithPendingConfirmation(): TrackerUrl[] {
  return getDb()
    .prepare(
      'SELECT * FROM tracker_urls WHERE pending_confirmation_at IS NOT NULL',
    )
    .all() as TrackerUrl[];
}

/**
 * Add a new seller URL to an existing tracker. Assigned the next-highest
 * position number so ordering is stable and the primary (position=0) never
 * shifts. Caller must verify tracker ownership before calling.
 *
 * `condition` defaults to 'new'. Pass 'warehouse' / 'refurb' / 'open_box'
 * for refurbished, Amazon Warehouse, or open-box listings respectively —
 * alerts append a label to the winning price when condition !== 'new'.
 */
export function addTrackerUrl(
  trackerId: number,
  url: string,
  condition: TrackerUrlCondition = 'new',
): TrackerUrl {
  const db = getDb();
  url = canonicalSellerUrl(url);
  const maxPos = db.prepare(
    'SELECT COALESCE(MAX(position), -1) as mp FROM tracker_urls WHERE tracker_id = ?',
  ).get(trackerId) as { mp: number };
  const nextPos = maxPos.mp + 1;
  // Mirror createTracker(): if this URL points at a known-blocked retailer
  // host, mark the seller as 'blocked' on insert so the UI is correct
  // immediately and the scheduler doesn't try (and fail) on it. Caller
  // (route layer) should refreshTrackerAggregates() after this so the
  // parent tracker's status rolls up.
  const blocked = isBlockedRetailerHost(url);
  const result = db.prepare(
    `INSERT INTO tracker_urls (tracker_id, url, position, condition, status, last_error, page_key)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    trackerId,
    url,
    nextPos,
    condition,
    blocked ? 'blocked' : 'active',
    blocked ? RETAILER_BLOCKED_ERROR_MESSAGE : null,
    // Its own URL's key until a scrape reads a price from the page it loads.
    normalizeTrackerUrl(url),
  );
  return getTrackerUrlById(Number(result.lastInsertRowid))!;
}

/**
 * Whether the store's newest reading is from before the app picked offers by
 * condition (schema.ts, offer_condition_since), so it may be another offer's.
 */
export function lastReadBeforeConditions(sellerId: number): boolean {
  return getDb().prepare(`
    SELECT 1 FROM settings
    WHERE user_id IS NULL AND key = 'offer_condition_since'
      AND value > (SELECT scraped_at FROM price_history WHERE tracker_url_id = ? ORDER BY id DESC LIMIT 1)
  `).get(sellerId) !== undefined;
}

/**
 * Delete a seller URL of the given tracker. A seller of any other tracker
 * counts as not found, so a caller that checked who owns the tracker can
 * only delete that tracker's sellers. Refuses to delete the last remaining
 * seller for a tracker — every tracker must keep at least one URL. If the
 * primary (position=0) is deleted, the next-lowest position is promoted to
 * primary and the tracker's `url` field is updated to match.
 */
export function deleteTrackerUrl(
  id: number,
  trackerId: number,
): { deleted: boolean; notFound?: boolean; error?: string } {
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM tracker_urls WHERE id = ? AND tracker_id = ?')
      .get(id, trackerId) as TrackerUrl | undefined;
    if (!row) return { deleted: false, notFound: true, error: 'Seller not found' };

    const siblings = db.prepare(
      'SELECT COUNT(*) as c FROM tracker_urls WHERE tracker_id = ?',
    ).get(row.tracker_id) as { c: number };
    if (siblings.c <= 1) {
      return { deleted: false, error: 'Cannot delete the last remaining seller for a tracker' };
    }

    // Its readings stay, with no store to say what they were: keep its label.
    db.prepare('UPDATE price_history SET condition = ? WHERE tracker_url_id = ?').run(row.condition, id);
    db.prepare('DELETE FROM tracker_urls WHERE id = ?').run(id);

    // If we just deleted the primary, promote the next-lowest position to
    // primary (position=0) and sync trackers.url.
    if (row.position === 0) {
      const next = db.prepare(
        'SELECT id, url FROM tracker_urls WHERE tracker_id = ? ORDER BY position ASC LIMIT 1',
      ).get(row.tracker_id) as { id: number; url: string };
      db.prepare('UPDATE tracker_urls SET position = 0 WHERE id = ?').run(next.id);
      followNewPrimary(row.tracker_id, next.url);
    }
    return { deleted: true };
  })();
}

/** The tracker's primary seller is now another one, at `url`. Call inside the transaction that changes it. */
function followNewPrimary(trackerId: number, url: string): void {
  const db = getDb();
  // The tracker's key is the new primary's from now on (as createTracker
  // sets it), not the old product's until the new seller first scrapes.
  const newKey = normalizeTrackerUrl(url);
  db.prepare('UPDATE trackers SET url = ?, normalized_url = ?, updated_at = datetime(\'now\') WHERE id = ?')
    .run(url, newKey, trackerId);
  // The new primary may be another product: the tracker lets go of its
  // page, and gets one for the new key. Best-effort, as at tracker
  // creation: a page failure never blocks changing a seller. Its own
  // savepoint, so a failure part-way leaves none of its writes behind.
  if (releasePagesOffKey(trackerId, url) > 0) {
    try {
      db.transaction(() => { createSlugForUrl(newKey, trackerId); })();
    } catch (err) {
      logger.warn({ err, trackerId }, 'Failed to create public_product_slug after a primary seller change');
    }
  }
}

/** A link that was changed for another (schema.ts, replaced_links). */
interface ReplacedLink {
  id: number;
  url: string;
  page_key: string | null;
  condition: TrackerUrlCondition;
  store_id: number | null;
}

/** What the tracker has from a link's own past, when that link is put on it (again). */
export interface LinkPast {
  /** The seller whose place it takes had this link before: the changes since are undone. */
  back: ReplacedLink | null;
  /** Replaced links whose readings become the new seller's own: this link, under the same label. */
  own: number[];
  /** There are prices to give back: from those links, or from a removed seller on this page. */
  priced: boolean;
}

/** Readings or alerts of this page, under this label, from a seller the tracker no longer has. */
const REMOVED_SELLERS = `tracker_id = @trackerId AND tracker_url_id IS NULL
  AND page_key IN (SELECT value FROM json_each(@keys)) AND COALESCE(condition, 'new') = @condition`;

/**
 * Look up the past of a link that is to take `seller`'s place: `keys` are
 * the product keys of its address and then of where it leads. The past of
 * another seller stays that seller's, and what was read on a link that was a
 * mistake comes back only for that very address.
 */
export function linkPast(seller: TrackerUrl, keys: string[], condition: TrackerUrlCondition): LinkPast {
  const db = getDb();
  const trackerId = seller.tracker_id;
  // By its address first, then by where it led: an old address can lead to another link's page by now.
  const closeness = (l: ReplacedLink): number =>
    keys.includes(normalizeTrackerUrl(l.url) ?? '') ? 1 : l.page_key && keys.includes(l.page_key) ? 2 : 3;
  const links = (db.prepare('SELECT id, url, page_key, condition, store_id FROM replaced_links WHERE tracker_id = ?').all(trackerId) as ReplacedLink[])
    .filter(l => closeness(l) < 3)
    .sort((a, b) => closeness(a) - closeness(b) || Number(b.condition === condition) - Number(a.condition === condition) || b.id - a.id);
  const back = links.find(l => l.store_id === seller.id) ?? null;
  const own = links.filter(l => l.condition === condition
    && (l === back || (l.store_id === null && normalizeTrackerUrl(l.url) === keys[0]))).map(l => l.id);
  const priced = db.prepare('SELECT 1 FROM price_history WHERE replaced_link IN (SELECT value FROM json_each(?)) LIMIT 1').get(JSON.stringify(own))
    ?? db.prepare(`SELECT 1 FROM price_history WHERE ${REMOVED_SELLERS} AND replaced_link IS NULL LIMIT 1`)
      .get({ trackerId, keys: JSON.stringify(keys), condition });
  return { back, own, priced: priced !== undefined };
}

/**
 * Put a new seller in an old one's place: its position, and the primary's
 * part if it was the primary. The old one goes as in deleteTrackerUrl (its
 * readings stay, with its label), so a check of it still running can't save
 * its price under the new link.
 *
 * The old link is written down in replaced_links, and its readings with it.
 * They go on counting, as do those of the links before it. Going back to one
 * of those (`past.back`) undoes the changes since: the old link and the ones
 * after `back` are left with no seller. Call rejoinPast next.
 */
export function replaceTrackerUrl(old: TrackerUrl, url: string, condition: TrackerUrlCondition, past: LinkPast): TrackerUrl {
  const db = getDb();
  return db.transaction(() => {
    const added = addTrackerUrl(old.tracker_id, url, condition);
    const link = db.prepare('INSERT INTO replaced_links (tracker_id, url, page_key, condition, store_id) VALUES (?, ?, ?, ?, ?)')
      .run(old.tracker_id, old.url, old.page_key ?? null, old.condition, old.id).lastInsertRowid;
    db.prepare('UPDATE price_history SET condition = ?, replaced_link = ? WHERE tracker_url_id = ?').run(old.condition, link, old.id);
    // In the order they were replaced: ids are never used twice.
    if (past.back) db.prepare('UPDATE replaced_links SET store_id = NULL WHERE store_id = ? AND id > ?').run(old.id, past.back.id);
    db.prepare('UPDATE replaced_links SET store_id = ? WHERE store_id = ?').run(added.id, old.id);
    noteReplacedStore(old.id, added.id);
    db.prepare('DELETE FROM tracker_urls WHERE id = ?').run(old.id);
    db.prepare('UPDATE tracker_urls SET position = ? WHERE id = ?').run(old.position, added.id);
    if (old.position === 0) followNewPrimary(old.tracker_id, added.url);
    return getTrackerUrlById(added.id)!;
  })();
}

/**
 * Give a seller what its link has from before: the readings of `past.own`,
 * and the readings and alerts of a removed seller on that page. Its price
 * checks and alert cooldowns then go on from there.
 */
export function rejoinPast(seller: TrackerUrl, keys: string[], past: LinkPast): void {
  const db = getDb();
  const own = JSON.stringify(past.own);
  const values = { trackerId: seller.tracker_id, keys: JSON.stringify(keys), condition: seller.condition, sellerId: seller.id };
  db.prepare(`UPDATE price_history SET tracker_url_id = @sellerId, condition = NULL WHERE ${REMOVED_SELLERS} AND replaced_link IS NULL`).run(values);
  db.prepare(`
    UPDATE price_history SET tracker_url_id = ?, condition = NULL, replaced_link = NULL
    WHERE replaced_link IN (SELECT value FROM json_each(?))
  `).run(seller.id, own);
  db.prepare('DELETE FROM replaced_links WHERE id IN (SELECT value FROM json_each(?))').run(own);
  // An alert doesn't say whose past it is in: left alone if another seller had the page too.
  db.prepare(`
    UPDATE notifications SET tracker_url_id = @sellerId WHERE ${REMOVED_SELLERS} AND NOT EXISTS (
      SELECT 1 FROM price_history h JOIN replaced_links l ON l.id = h.replaced_link
      WHERE l.tracker_id = @trackerId AND l.store_id <> @sellerId AND h.page_key IN (SELECT value FROM json_each(@keys)))
  `).run(values);
}

/**
 * Update scrape state on a single seller row. Called by the scheduler
 * after each per-seller check. Does not touch trackers.url or anything
 * that belongs to the parent tracker; that aggregation happens separately
 * in refreshTrackerAggregates().
 */
export function updateTrackerUrl(id: number, data: Partial<{
  last_price: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  status: string;
  pending_confirmation_price: number | null;
  pending_confirmation_at: string | null;
  availability: string;
  availability_changed_at: string | null;
  dormant_step: number;
  next_retry_at: string | null;
  failure_kind: FailureKind | null;
  fetch_via: 'server' | 'browser_box';
  // Set with last_price: the key of the page that price was read on, and
  // the strategy that read it.
  page_key: string | null;
  last_source: string | null;
  quiet_price: number | null;
}>): TrackerUrl | undefined {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }
  if (fields.length === 0) return getTrackerUrlById(id);
  fields.push("updated_at = datetime('now')");
  getDb().prepare(`UPDATE tracker_urls SET ${fields.join(', ')} WHERE id = @id`).run(values);
  return getTrackerUrlById(id);
}

/**
 * Update just the normalized_url column. Called by the scheduler when
 * a primary-seller scrape resolves a different final URL than what's
 * stored (e.g., a.co short link redirects to amazon.com/dp/...).
 */
export function updateTrackerNormalizedUrl(trackerId: number, normalizedUrl: string | null): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run(normalizedUrl, trackerId);
    // Keep the stored key of the tracker's public page in step, so the
    // community feed join (on normalized_url) still finds it. If another
    // page already owns the new key (the full URL a short link resolved
    // to), the two are one product and this page folds into that one.
    if (normalizedUrl) movePagesToKey(trackerId, normalizedUrl);
  })();
}

type BoundPage = { slug: string; normalized_url: string; product_title: string | null; tracker_id: number | null };

/**
 * Move the public page(s) bound to a tracker onto the tracker's new key.
 * - The page's key is the key of the tracker's own store short link (a.co,
 *   amzn.to, amzn.eu) and a page owns the new key: the new key is what that link
 *   resolves to, one product. The page folds into the page that owns it
 *   (foldPageInto). While another tracker is still on the short key, the
 *   fold waits: the page is bound to the oldest such tracker, and folds
 *   when the last of them resolves.
 * - Otherwise a titled page stays on its key, whatever the new key is (a
 *   primary seller swapped to another product, a store moving the product,
 *   one wrong final URL): its title names one product, so it never takes
 *   another's prices, link or title. The tracker lets go of it
 *   (releasePage). So does an untitled page when another page owns the new
 *   key: it may not be the same product, so it isn't merged either.
 * - An untitled page with no page on the new key moves to it (a short link
 *   resolving on its first scrape, before the title is read).
 * So afterwards no page stays bound to this tracker on another key (a
 * deferred page is bound to a tracker on its own key). After a fold, deferral or
 * release this tracker uses the page for its new key: createSlugForUrl
 * makes it, or adopts it if its tracker is gone. Call inside the
 * transaction that re-keys the tracker. Returns what changed, for logs and
 * tests.
 */
export function movePagesToKey(
  trackerId: number,
  key: string,
): { folded: number; deferred: number; moved: number; released: number } {
  const db = getDb();
  const bound = db.prepare(
    'SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs WHERE tracker_id = ? AND normalized_url <> ?',
  ).all(trackerId, key) as BoundPage[];
  const owner = db.prepare('SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs WHERE normalized_url = ?');
  const tracker = db.prepare('SELECT url FROM trackers WHERE id = ?').get(trackerId) as { url: string } | undefined;
  const shortLinkKey = tracker && isShortLinkUrl(tracker.url) ? normalizeTrackerUrl(tracker.url) : null;
  let folded = 0;
  let deferred = 0;
  let moved = 0;
  let released = 0;
  for (const page of bound) {
    const winner = owner.get(key) as BoundPage | undefined;
    if (winner && page.normalized_url === shortLinkKey) {
      if (releasePage(page, trackerId) !== null) {
        deferred++;
        continue;
      }
      foldPageInto(page, winner, trackerId);
      folded++;
      continue;
    }
    if (page.product_title !== null || winner) {
      releasePage(page, trackerId);
      released++;
      continue;
    }
    db.prepare('UPDATE public_product_slugs SET normalized_url = ? WHERE slug = ?').run(key, page.slug);
    moved++;
  }
  if (folded + deferred + released > 0) createSlugForUrl(key, trackerId);
  else adoptOrphanPage(key, trackerId);
  return { folded, deferred, moved, released };
}

/**
 * A tracker lets go of a page: the page goes to the oldest other tracker
 * still on the page's key (never a private one), else to none (it then shows its stored key's
 * data, and the next tracker added for that key adopts it). Returns the
 * tracker it went to.
 */
function releasePage(page: BoundPage, trackerId: number): number | null {
  const db = getDb();
  const other = (db.prepare(`SELECT MIN(t.id) AS id FROM trackers t WHERE t.normalized_url = ? AND t.id <> ? AND ${publicItemSql('t')}`)
    .get(page.normalized_url, trackerId) as { id: number | null }).id;
  db.prepare('UPDATE public_product_slugs SET tracker_id = ? WHERE slug = ?').run(other, page.slug);
  return other;
}

/** A page on the key whose tracker is gone (or let go of it) is this tracker's again, unless that is private. */
function adoptOrphanPage(key: string, trackerId: number): void {
  if (isPrivateItemId(trackerId)) return;
  getDb().prepare('UPDATE public_product_slugs SET tracker_id = ? WHERE normalized_url = ? AND tracker_id IS NULL')
    .run(trackerId, key);
}

/**
 * The tracker's link changed to `url`. Its pages for any other key are let
 * go of now (releasePage), before a scrape could re-key the tracker and
 * its pages follow. A link with the same key keeps the page. Returns how
 * many it let go of. Call inside the transaction that changes the URL.
 */
function releasePagesOffKey(trackerId: number, url: string): number {
  const bound = getDb().prepare(
    'SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs WHERE tracker_id = ? AND normalized_url IS NOT ?',
  ).all(trackerId, normalizeTrackerUrl(url)) as BoundPage[];
  for (const page of bound) releasePage(page, trackerId);
  if (bound.length > 0) {
    logger.info({ trackerId, released: bound.length }, "A tracker's link changed; it let go of its public page");
  }
  return bound.length;
}

/**
 * Fold a duplicate page into the page that owns the key: the duplicate is
 * deleted, and its slug, and every old slug that pointed at it, redirect to
 * the winner. The winner keeps its own title. The duplicate's title is not
 * copied: an untitled winner is titled by the scrape of its own key
 * (adoptScrapedTitle, which runs straight after a re-key). The tracker is
 * then left with no bound page, so movePagesToKey's createSlugForUrl call
 * gives it the winner (adopting it if the winner's tracker is gone).
 */
function foldPageInto(page: BoundPage, winner: BoundPage, trackerId: number): void {
  const db = getDb();
  db.prepare('DELETE FROM public_product_slugs WHERE slug = ?').run(page.slug);
  db.prepare('UPDATE public_product_slug_redirects SET slug = ? WHERE slug = ?').run(winner.slug, page.slug);
  db.prepare('INSERT OR REPLACE INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, ?)')
    .run(slugRedirectKey(page.slug), winner.slug, Date.now());
  logger.info({ trackerId }, 'Folded a duplicate public page into the page for its product');
}

/**
 * Delete a seller's price rows written after `afterId` (a new seller's stray
 * one). Both ids must match, so a caller passing the wrong one deletes
 * nothing. Returns how many.
 */
export function deletePriceHistoryForTrackerUrl(trackerUrlId: number, trackerId: number, afterId: number = 0): number {
  return getDb().prepare('DELETE FROM price_history WHERE tracker_url_id = ? AND tracker_id = ? AND id > ?')
    .run(trackerUrlId, trackerId, afterId).changes;
}

/** The newest price row's id, of any seller; 0 when there is none. */
export function newestPriceRowId(): number {
  return (getDb().prepare('SELECT COALESCE(MAX(id), 0) AS id FROM price_history').get() as { id: number }).id;
}

/**
 * Recompute the tracker's own price and state from its stores
 * (trackerAggregates). Called after anything that changes a store.
 */
export function refreshTrackerAggregates(trackerId: number): void {
  const db = getDb();
  const sellers = db.prepare('SELECT * FROM tracker_urls WHERE tracker_id = ?').all(trackerId) as TrackerUrl[];
  const tracker = getTrackerById(trackerId);
  if (sellers.length === 0 || !tracker) return;
  db.prepare(`
    UPDATE trackers
    SET last_price = @last_price, last_checked_at = @last_checked_at, status = @status,
        last_error = @last_error, consecutive_failures = @consecutive_failures,
        updated_at = datetime('now')
    WHERE id = @id
  `).run({ ...trackerAggregates(tracker, sellers), id: trackerId });
}

// --- Price History ---

/**
 * Which key rule wrote a price row's or alert's page_key (key_rule, v39).
 * This build writes `regional` with every key it computes; an older build
 * leaves NULL. The every-start pass (rekeyRegionalStores) moves only NULL
 * rows and marks the ones it has looked at `checked`, so it never moves a
 * read this build keyed itself, such as a regional seller's read that
 * landed on the US store's page.
 */
export const KEY_RULE = { checked: 1, regional: 2 } as const;

export function addPriceRecord(
  trackerId: number,
  price: number,
  currency: string = 'USD',
  trackerUrlId: number | null = null,
  // Extraction strategy that produced the price ('ai_fallback' for a
  // model-read price). Required: a NULL source counts publicly as a
  // pre-v23 read (lib/public-sources.ts), so no writer may leave it out.
  source: string,
  // The key of the page the price was read on (normalizeTrackerUrl of the
  // loaded page's final URL). Omitted: the seller's own page_key. No seller:
  // none, and no public surface counts the row.
  pageKey?: string | null,
): PriceRecord {
  // A key this build computed is marked as this rule's; one copied from the
  // seller may be an older build's, so it is left for the pass to check.
  const stmt = getDb().prepare(`
    INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, page_key, key_rule)
    VALUES (?, ?, ?, ?, ?, ${pageKey === undefined ? '(SELECT page_key FROM tracker_urls WHERE id = ?)' : '?'}, ?)
  `);
  const result = stmt.run(trackerId, trackerUrlId, price, currency, source, pageKey === undefined ? trackerUrlId : pageKey,
    pageKey === undefined ? null : KEY_RULE.regional);
  return getDb().prepare('SELECT * FROM price_history WHERE id = ?').get(Number(result.lastInsertRowid)) as PriceRecord;
}

export function getPriceHistory(trackerId: number, range?: string): PriceRecord[] {
  let dateFilter = '';
  if (range) {
    const match = range.match(/^(\d+)([dhm])$/);
    if (match) {
      const [, num, unit] = match;
      const unitMap: Record<string, string> = { d: 'days', h: 'hours', m: 'minutes' };
      dateFilter = `AND scraped_at >= datetime('now', '-${num} ${unitMap[unit]}')`;
    }
  }
  return getDb().prepare(`
    SELECT * FROM price_history
    WHERE tracker_id = ? ${dateFilter}
    ORDER BY scraped_at ASC
  `).all(trackerId) as PriceRecord[];
}

/**
 * Price history rows joined with the seller URL that produced each one.
 * Used by the CSV/JSON export and TrackerDetail's per-seller breakdown so
 * each row carries enough context to disambiguate which retailer sold at
 * which price.
 */
export interface PriceHistoryWithSeller extends PriceRecord {
  seller_url: string | null;
  /** The store's label now, or a removed store's when it was removed; null when not known. */
  condition: TrackerUrlCondition | null;
  /** The store that took its store's place, whose line on the chart it is part of. */
  replaced_by_url: string | null;
}

export function getPriceHistoryWithSeller(
  trackerId: number,
  range?: string,
): PriceHistoryWithSeller[] {
  let dateFilter = '';
  if (range) {
    const match = range.match(/^(\d+)([dhm])$/);
    if (match) {
      const [, num, unit] = match;
      const unitMap: Record<string, string> = { d: 'days', h: 'hours', m: 'minutes' };
      dateFilter = `AND ph.scraped_at >= datetime('now', '-${num} ${unitMap[unit]}')`;
    }
  }
  return getDb().prepare(`
    SELECT ph.*, tu.url as seller_url, COALESCE(tu.condition, ph.condition) as condition, after.url as replaced_by_url
    FROM price_history ph
    LEFT JOIN tracker_urls tu ON tu.id = ph.tracker_url_id
    LEFT JOIN replaced_links link ON link.id = ph.replaced_link
    LEFT JOIN tracker_urls after ON after.id = link.store_id
    WHERE ph.tracker_id = ? ${dateFilter}
    ORDER BY ph.scraped_at ASC
  `).all(trackerId) as PriceHistoryWithSeller[];
}

export function getRecentPricesForAllTrackers(userId: number, limit: number = 10): Record<number, number[]> {
  const rows = getDb().prepare(`
    ${USER_TRACKER_CURRENCIES}
    SELECT ph.tracker_id, ph.price FROM (
      SELECT p.tracker_id, p.price, ROW_NUMBER() OVER (PARTITION BY p.tracker_id ORDER BY p.scraped_at DESC) as rn
      FROM tc JOIN price_history p ON p.tracker_id = tc.id AND p.currency = tc.cur AND ${readingCountsSql('p')}
    ) ph WHERE ph.rn <= ?
    ORDER BY ph.tracker_id, ph.rn DESC
  `).all(userId, limit) as { tracker_id: number; price: number }[];

  const result: Record<number, number[]> = {};
  for (const row of rows) {
    if (!result[row.tracker_id]) result[row.tracker_id] = [];
    result[row.tracker_id].push(row.price);
  }
  return result;
}

export interface TrackerStat {
  sparkline: number[];
  min_price: number | null;
  min_price_at: string | null;
}

/**
 * Combined per-tracker stats powering the Dashboard card visuals: the
 * recent-price sparkline and the all-time low (with timestamp). Merged into
 * one query pair so the Dashboard doesn't need a separate round-trip.
 */
export function getTrackerStats(userId: number, sparklineLimit: number = 10): Record<number, TrackerStat> {
  const db = getDb();

  const sparkRows = db.prepare(`
    ${USER_TRACKER_CURRENCIES}
    SELECT ph.tracker_id, ph.price FROM (
      SELECT p.tracker_id, p.price, ROW_NUMBER() OVER (PARTITION BY p.tracker_id ORDER BY p.scraped_at DESC) as rn
      FROM tc JOIN price_history p ON p.tracker_id = tc.id AND p.currency = tc.cur AND ${readingCountsSql('p')}
    ) ph WHERE ph.rn <= ?
    ORDER BY ph.tracker_id, ph.rn DESC
  `).all(userId, sparklineLimit) as { tracker_id: number; price: number }[];

  // All-time low per tracker, plus the earliest timestamp at which that low
  // was reached. Window function picks the row with the smallest price per
  // tracker, ties broken by earliest scrape time. Both count only readings in
  // the tracker's currency: another store's prices can't be compared. The low
  // counts the same readings as the advice (db/advice.ts), so they agree.
  const lowRows = db.prepare(`
    ${USER_TRACKER_CURRENCIES}
    SELECT tracker_id, min_price, min_price_at FROM (
      SELECT
        p.tracker_id,
        p.price as min_price,
        p.scraped_at as min_price_at,
        ROW_NUMBER() OVER (PARTITION BY p.tracker_id ORDER BY p.price ASC, p.scraped_at ASC) as rn
      FROM tc JOIN price_history p ON p.tracker_id = tc.id AND ${COUNTED_READING}
    ) WHERE rn = 1
  `).all(userId) as { tracker_id: number; min_price: number; min_price_at: string }[];

  const result: Record<number, TrackerStat> = {};
  for (const row of sparkRows) {
    if (!result[row.tracker_id]) result[row.tracker_id] = { sparkline: [], min_price: null, min_price_at: null };
    result[row.tracker_id].sparkline.push(row.price);
  }
  for (const row of lowRows) {
    if (!result[row.tracker_id]) result[row.tracker_id] = { sparkline: [], min_price: null, min_price_at: null };
    result[row.tracker_id].min_price = row.min_price;
    result[row.tracker_id].min_price_at = row.min_price_at;
  }
  return result;
}

/**
 * Fuzzy search for the authenticated user's trackers by name. Used by
 * the NL-query OpenClaw skill: "the LG monitor" -> needs to resolve to
 * a tracker_id. Case-insensitive substring match, ranked by name length
 * (shorter names that contain the query rank higher — they're more
 * likely the exact thing the user meant).
 *
 * Returns the smallest useful set of fields for disambiguation: id,
 * name, last_price with its label and whether it can be had now, and
 * ai_verdict_tier. Capped at `limit` (default 5).
 */
export function searchTrackersByName(userId: number, q: string, limit: number = 5): Array<{
  id: number;
  name: string;
  last_price: number | null;
  price_condition: TrackerUrlCondition | null;
  price_gap: PriceSource['price_gap'];
  ai_verdict_tier: 'BUY' | 'WAIT' | 'HOLD' | null;
}> {
  const trimmed = q.trim();
  if (!trimmed) return [];
  const pattern = '%' + trimmed.toLowerCase() + '%';
  const rows = getDb().prepare(`
    SELECT id, name, last_price
    FROM trackers
    WHERE user_id = ?
      AND status = 'active'
      AND lower(name) LIKE ?
    ORDER BY length(name) ASC, name ASC
    LIMIT ?
  `).all(userId, pattern, limit) as Array<{ id: number; name: string; last_price: number | null }>;
  const advice = getAdvice(rows.map(r => r.id));
  const sources = priceSources(rows.map(r => r.id));
  return rows.map(r => {
    const { price_condition, price_gap } = sources.get(r.id)!;
    return { ...r, price_condition, price_gap, ai_verdict_tier: advice.get(r.id)?.tier ?? null };
  });
}

// --- Notifications ---

/**
 * What alert_type says of an alert sent only for the newer rules. The column
 * takes a fixed list of words (schema.ts), and rebuilding the table for a new
 * one is the bigger risk; this one was reserved and never used. Write it
 * here, never read it: `newer_rules` says what such an alert was for.
 */
const NEWER_RULES_ALERT_TYPE = 'digest';

export function addNotification(
  trackerId: number,
  price: number,
  // notifications.threshold_price is NOT NULL (pre-v20 schema). Record-low
  // alerts can fire on trackers with no threshold; they store 0 here and
  // alert_type carries the real meaning (spec phase 1).
  thresholdPrice: number,
  channel: string | null = null,
  trackerUrlId: number | null = null,
  alertType: string = 'threshold',
  // The key of the page the alert's price was read on; as addPriceRecord.
  pageKey?: string | null,
  // The strategy that read the alert's price (price_history.source).
  // Omitted: the seller's last_source.
  source?: string | null,
  // The newer rules it was sent for, and whether for nothing else.
  newer: { news: NewReason[]; only: boolean } = { news: [], only: false },
): NotificationRecord {
  const { news, only } = newer;
  const stmt = getDb().prepare(`
    INSERT INTO notifications (tracker_id, tracker_url_id, price, threshold_price, channel, alert_type, page_key, source, key_rule, condition, newer_rules)
    VALUES (?, ?, ?, ?, ?, ?,
      ${pageKey === undefined ? '(SELECT page_key FROM tracker_urls WHERE id = ?)' : '?'},
      ${source === undefined ? '(SELECT last_source FROM tracker_urls WHERE id = ?)' : '?'}, ?,
      (SELECT condition FROM tracker_urls WHERE id = ?), ?)
  `);
  const result = stmt.run(trackerId, trackerUrlId, price, only ? 0 : thresholdPrice, channel, only ? NEWER_RULES_ALERT_TYPE : alertType,
    pageKey === undefined ? trackerUrlId : pageKey,
    source === undefined ? trackerUrlId : source,
    pageKey === undefined ? null : KEY_RULE.regional, // as addPriceRecord
    trackerUrlId,
    news.length === 0 ? null
      : JSON.stringify({
        rules: news.map(n => n.rule), reason: news.map(n => n.text).join('. '), only: only ? 1 : 0,
        usual: news.find(n => n.rule === 'below_usual')?.comparedWith, // for the weekly summary
      }));
  return getDb().prepare('SELECT * FROM notifications WHERE id = ?').get(Number(result.lastInsertRowid)) as NotificationRecord;
}

/**
 * Notification history for a user, joining in tracker name/url and the
 * specific seller URL that triggered the alert (nullable for pre-multi-
 * seller migration rows). Optional trackerId filter powers the per-tracker
 * "Recent Alerts" section on TrackerDetail.
 */
export function getNotificationHistory(
  userId: number,
  trackerId?: number,
  limit: number = 100,
): NotificationHistoryRow[] {
  const rows = getDb().prepare(`
    SELECT n.*,
           t.name as tracker_name, t.url as tracker_url,
           tu.url as seller_url,
           COALESCE(n.condition, tu.condition) as condition,
           tu.page_key as seller_key, t.normalized_url as tracker_key
    FROM notifications n
    INNER JOIN trackers t ON t.id = n.tracker_id
    LEFT JOIN tracker_urls tu ON tu.id = n.tracker_url_id
    WHERE t.user_id = ? ${trackerId !== undefined ? 'AND n.tracker_id = ?' : ''}
    ORDER BY n.sent_at DESC
    LIMIT ?
  `).all(...(trackerId !== undefined ? [userId, trackerId, limit] : [userId, limit])) as Array<
    Omit<NotificationHistoryRow, 'currency' | 'reason'> & { page_key?: string | null; seller_key: string | null; tracker_key: string | null }
  >;
  // An alert's currency is its price's store's: the page it was read on
  // (its page_key), else its seller's, else its tracker's.
  return rows.map(({ seller_key, tracker_key, newer_rules, ...r }) => ({
    ...r,
    reason: newer_rules ? (JSON.parse(newer_rules) as { reason: string }).reason : null,
    currency: r.page_key || seller_key || r.seller_url
      ? currencyFor(r.page_key || seller_key || r.seller_url)
      : storeCurrency(tracker_key, r.tracker_url),
  }));
}

/**
 * Count of the user's unread notifications (read_at IS NULL). Backs the
 * bell/drawer badge — a COUNT here beats shipping 200 history rows to the
 * client just to derive a number.
 */
export function getUnreadNotificationCount(userId: number): number {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS c
    FROM notifications n
    INNER JOIN trackers t ON t.id = n.tracker_id
    WHERE t.user_id = ? AND n.read_at IS NULL
  `).get(userId) as { c: number };
  return row.c;
}

/**
 * Mark every unread notification belonging to the user as read. Fired when
 * the /notifications page loads. Returns how many rows flipped.
 */
export function markNotificationsRead(userId: number): number {
  return getDb().prepare(`
    UPDATE notifications SET read_at = datetime('now')
    WHERE read_at IS NULL
      AND tracker_id IN (SELECT id FROM trackers WHERE user_id = ?)
  `).run(userId).changes;
}

/**
 * Most recent notification for a specific (seller, channel) pair. Drives
 * the per-channel cooldown gate in the scheduler — Discord firing does
 * not silence ntfy etc. `besidesNewerRules`: leave out alerts sent only for
 * the newer rules (alerts/rules.ts), which don't hold back a target, a record
 * low or a restock.
 */
export function getLastNotificationForSellerChannel(
  trackerId: number,
  trackerUrlId: number,
  channel: string,
  besidesNewerRules: boolean = false,
): NotificationRecord | undefined {
  return getDb().prepare(`
    SELECT * FROM notifications
    WHERE tracker_id = ? AND tracker_url_id = ? AND channel = ? ${besidesNewerRules ? "AND json_extract(newer_rules, '$.only') IS NOT 1" : ''}
    ORDER BY sent_at DESC
    LIMIT 1
  `).get(trackerId, trackerUrlId, channel) as NotificationRecord | undefined;
}

// --- Settings ---

import { encrypt, decrypt, isEncrypted } from '../crypto/settings-crypto.js';

// Only these keys are encrypted at rest. Any other setting key would be
// stored plaintext as before — add to this set if you introduce another
// credential-like setting.
const ENCRYPTED_KEYS = new Set([
  'discord_webhook_url',
  'ntfy_url',
  'ntfy_token',
  'generic_webhook_url',
  'email_recipient',
]);

function maybeDecrypt(key: string, value: string): string {
  if (!ENCRYPTED_KEYS.has(key)) return value;
  // Old rows from before migration v3 may still be plaintext if the
  // migration was skipped or for a setting added before encryption shipped.
  // Only decrypt values that carry our version prefix.
  if (!isEncrypted(value)) return value;
  return decrypt(value);
}

function maybeEncrypt(key: string, value: string): string {
  if (!ENCRYPTED_KEYS.has(key)) return value;
  // Empty string means "unset" — don't encrypt the empty string, just store
  // it as-is so the UI can show a blank field.
  if (value === '') return value;
  return encrypt(value);
}

export function getSetting(key: string, userId?: number | null): string | undefined {
  let raw: string | undefined;
  if (userId !== undefined && userId !== null) {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ? AND user_id = ?').get(key, userId) as { value: string } | undefined;
    raw = row?.value;
  } else {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ? AND user_id IS NULL').get(key) as { value: string } | undefined;
    raw = row?.value;
  }
  if (raw === undefined) return undefined;
  return maybeDecrypt(key, raw);
}

export function setSetting(key: string, value: string, userId?: number | null): void {
  const stored = maybeEncrypt(key, value);
  if (userId !== undefined && userId !== null) {
    getDb().prepare(`
      INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?)
      ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
    `).run(userId, key, stored);
  } else {
    const db = getDb();
    db.prepare('DELETE FROM settings WHERE key = ? AND user_id IS NULL').run(key);
    db.prepare('INSERT INTO settings (user_id, key, value) VALUES (NULL, ?, ?)').run(key, stored);
  }
}

export function getAllSettings(userId: number): Record<string, string> {
  const rows = getDb().prepare('SELECT key, value FROM settings WHERE user_id = ?').all(userId) as { key: string; value: string }[];
  return Object.fromEntries(rows.map(r => [r.key, maybeDecrypt(r.key, r.value)]));
}

export interface OverlapResult {
  count: number;
  names: string[];
  communityLow: number | null;
}

/**
 * Compute the overlap for a single tracker owned by `userId`.
 * - count: number of OTHER users' trackers sharing the same normalized_url
 *   (dedupes across a user who tracks the same product twice)
 * - names: display names of those OTHER users who have
 *   share_display_name = 'true'
 * - communityLow: the lowest current price of ALL users' sellers (self
 *   INCLUDED) whose last price was read on this product's own page
 *   (page_key), null if none
 *
 * Returns null when the tracker isn't owned by `userId` so the route
 * layer can 404 without leaking other users' tracker IDs.
 */
export function getOverlapForTracker(trackerId: number, userId: number): OverlapResult | null {
  const db = getDb();
  const tracker = db.prepare('SELECT normalized_url, count_all_conditions FROM trackers WHERE id = ? AND user_id = ?')
    .get(trackerId, userId) as { normalized_url: string | null; count_all_conditions: number | null } | undefined;
  if (!tracker) return null;
  if (!tracker.normalized_url) {
    return { count: 0, names: [], communityLow: null };
  }

  const peers = db.prepare(`
    SELECT t.user_id, u.display_name
    FROM trackers t
    JOIN users u ON u.id = t.user_id
    WHERE t.normalized_url = ? AND t.user_id != ? AND ${publicItemSql('t')}
  `).all(tracker.normalized_url, userId) as { user_id: number; display_name: string }[];

  // Dedupe peers by user_id — a user tracking the same product twice
  // shouldn't inflate the count.
  const seen = new Set<number>();
  const uniquePeers: { user_id: number; display_name: string }[] = [];
  for (const p of peers) {
    if (seen.has(p.user_id)) continue;
    seen.add(p.user_id);
    uniquePeers.push(p);
  }

  // Respect each peer's share_display_name setting. Missing or 'false' = hidden.
  const shareRows = uniquePeers.length === 0 ? [] : db.prepare(
    `SELECT user_id, value FROM settings WHERE key = 'share_display_name' AND user_id IN (${uniquePeers.map(() => '?').join(',')})`,
  ).all(...uniquePeers.map(p => p.user_id)) as { user_id: number; value: string }[];
  const optedIn = new Set(shareRows.filter(r => r.value === 'true').map(r => r.user_id));
  const names = uniquePeers.filter(p => optedIn.has(p.user_id)).map(p => p.display_name);

  // Only prices read on this product's own page, not a tracker's other sellers.
  return { count: uniquePeers.length, names, communityLow: lowestCurrentPriceOnPage(tracker.normalized_url, tracker.count_all_conditions !== 1) };
}

/**
 * Compute overlap counts for every tracker owned by `userId`. Single
 * query so the dashboard doesn't fire one HTTP request per tracker.
 */
export function getOverlapCountsForUser(userId: number): Record<number, number> {
  const rows = getDb().prepare(`
    SELECT t.id AS tracker_id,
           (SELECT COUNT(DISTINCT peer.user_id)
            FROM trackers peer
            WHERE peer.normalized_url = t.normalized_url
              AND peer.user_id != t.user_id AND ${publicItemSql('peer')}) AS count
    FROM trackers t
    WHERE t.user_id = ? AND t.normalized_url IS NOT NULL
  `).all(userId) as { tracker_id: number; count: number }[];
  const out: Record<number, number> = {};
  for (const r of rows) out[r.tracker_id] = r.count;
  return out;
}

// --- AI Buyer's Assistant ---

// AI Buyer's Assistant write helpers — only generators.ts calls these.

/** `signalsJson` is what the summary was written from (db/advice.ts checks it). */
export function updateTrackerAISummary(trackerId: number, summary: string, signalsJson: string): void {
  getDb().prepare(`
    UPDATE trackers SET
      ai_summary = ?,
      ai_summary_updated_at = ?,
      ai_signals_json = ?,
      ai_failure_count = 0
    WHERE id = ?
  `).run(summary, Date.now(), signalsJson, trackerId);
}

export function incrementAIFailureCount(trackerId: number): void {
  getDb().prepare(`
    UPDATE trackers SET ai_failure_count = ai_failure_count + 1 WHERE id = ?
  `).run(trackerId);
}

export function getTrackersWithStaleSummary(stalerThanMs: number, limit: number): Tracker[] {
  return getDb().prepare(`
    SELECT * FROM trackers
    WHERE status = 'active'
      AND (ai_summary_updated_at IS NULL OR ai_summary_updated_at < ?)
    ORDER BY COALESCE(ai_summary_updated_at, 0) ASC
    LIMIT ?
  `).all(Date.now() - stalerThanMs, limit) as Tracker[];
}

/**
 * Returns price observations for a tracker since `sinceMs` (unix ms),
 * shaped as { price, recorded_at } where recorded_at is unix ms.
 *
 * NOTE: the underlying column is `scraped_at` (TEXT ISO datetime), not
 * a unix-ms integer. We convert at the boundary so the AI signals
 * code (PriceObservation type) can work in unix ms throughout.
 */
export function getRecentSuccessfulPricesForTracker(
  trackerId: number,
  sinceMs: number,
): Array<{ price: number; recorded_at: number }> {
  const sinceIso = new Date(sinceMs).toISOString();
  const rows = getDb().prepare(`
    SELECT ph.price, ph.scraped_at FROM price_history ph
    WHERE ph.tracker_id = ? AND ph.scraped_at >= ?
      -- The tracker's currency and the labels that count only. A removed
      -- store's too: how sure a verdict is decides which channels get an
      -- alert (scheduler/cron.ts), and a removal must not change that.
      AND ph.currency = ? AND ${labelCountsSql('ph')}
    ORDER BY ph.scraped_at ASC
  `).all(trackerId, sinceIso, currencyOfTracker(trackerId)) as Array<{ price: number; scraped_at: string }>;
  return rows.map(r => ({ price: r.price, recorded_at: new Date(r.scraped_at).getTime() }));
}

// --- User API tokens (browser extension) ---

export interface UserApiTokenRow {
  id: number;
  user_id: number;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface CreatedUserApiToken {
  id: number;
  name: string;
  token: string;     // plaintext — returned ONLY here, never stored
  prefix: string;
  created_at: number;
}

function hashToken(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

export function createUserApiToken(userId: number, name: string): CreatedUserApiToken {
  const plaintext = 'pt_' + randomBytes(32).toString('base64url');
  const token_hash = hashToken(plaintext);
  const prefix = plaintext.slice(0, 8);
  const created_at = Date.now();
  const id = Number(getDb().prepare(
    `INSERT INTO user_api_tokens (user_id, name, token_hash, prefix, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(userId, name, token_hash, prefix, created_at).lastInsertRowid);
  return { id, name, token: plaintext, prefix, created_at };
}

export function listUserApiTokensForUser(userId: number): UserApiTokenRow[] {
  return getDb().prepare(
    `SELECT id, user_id, name, prefix, created_at, last_used_at, revoked_at
     FROM user_api_tokens WHERE user_id = ? ORDER BY created_at DESC`,
  ).all(userId) as UserApiTokenRow[];
}

interface ActiveTokenLookup {
  id: number;
  user_id: number;
}

export function findActiveTokenByHash(token_hash: string): ActiveTokenLookup | null {
  const row = getDb().prepare(
    `SELECT id, user_id FROM user_api_tokens
     WHERE token_hash = ? AND revoked_at IS NULL`,
  ).get(token_hash) as ActiveTokenLookup | undefined;
  return row ?? null;
}

export function revokeUserApiToken(tokenId: number, userId: number): boolean {
  const result = getDb().prepare(
    `UPDATE user_api_tokens SET revoked_at = ?
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
  ).run(Date.now(), tokenId, userId);
  return result.changes > 0;
}

export function touchTokenLastUsed(tokenId: number): void {
  getDb().prepare(`UPDATE user_api_tokens SET last_used_at = ? WHERE id = ?`)
    .run(Date.now(), tokenId);
}

// === Projects ===

export type { Project, ProjectTracker, BasketMember, BasketState, IneligibleReason } from '../projects/types.js';
import type { Project, BasketMember } from '../projects/types.js';

export function listProjectsForUser(userId: number, status?: 'active' | 'archived'): Project[] {
  if (status) {
    return getDb().prepare(
      `SELECT * FROM projects WHERE user_id = ? AND status = ? ORDER BY created_at DESC`
    ).all(userId, status) as Project[];
  }
  return getDb().prepare(
    `SELECT * FROM projects WHERE user_id = ? ORDER BY created_at DESC`
  ).all(userId) as Project[];
}

export function getProjectById(id: number, userId?: number): Project | undefined {
  const row = userId !== undefined
    ? getDb().prepare(`SELECT * FROM projects WHERE id = ? AND user_id = ?`).get(id, userId)
    : getDb().prepare(`SELECT * FROM projects WHERE id = ?`).get(id);
  return row as Project | undefined;
}

export function createProject(args: { user_id: number; name: string; target_total: number }): number {
  const result = getDb().prepare(
    `INSERT INTO projects (user_id, name, target_total) VALUES (?, ?, ?)`
  ).run(args.user_id, args.name, args.target_total);
  return Number(result.lastInsertRowid);
}

export function updateProject(
  id: number,
  args: { name?: string; target_total?: number; status?: 'active' | 'archived' }
): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (args.name !== undefined) { sets.push('name = ?'); values.push(args.name); }
  if (args.target_total !== undefined) { sets.push('target_total = ?'); values.push(args.target_total); }
  if (args.status !== undefined) { sets.push('status = ?'); values.push(args.status); }
  if (sets.length === 0) return;
  // Another target, or archived and back: a total already seen no longer
  // stays quiet (an archived project isn't kept up to date).
  sets.push('quiet_total = CASE WHEN target_total = COALESCE(?, target_total) AND status = COALESCE(?, status) THEN quiet_total END');
  values.push(args.target_total ?? null, args.status ?? null);
  sets.push("updated_at = datetime('now')");
  values.push(id);
  getDb().prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...values);
}

/** The total its owner has already seen (db/condition-changes.ts), or null for none. */
export function setProjectQuietTotal(id: number, total: number | null): void {
  getDb().prepare('UPDATE projects SET quiet_total = ? WHERE id = ?').run(total, id);
}

export function deleteProject(id: number): void {
  getDb().prepare(`DELETE FROM projects WHERE id = ?`).run(id);
}

export function addProjectTracker(args: {
  project_id: number;
  tracker_id: number;
  per_item_ceiling?: number | null;
  position?: number;
}): void {
  const position = args.position ?? 0;
  const ceiling = args.per_item_ceiling ?? null;
  getDb().prepare(
    `INSERT INTO project_trackers (project_id, tracker_id, per_item_ceiling, position) VALUES (?, ?, ?, ?)`
  ).run(args.project_id, args.tracker_id, ceiling, position);
  // Other items: the total already seen was of something else.
  setProjectQuietTotal(args.project_id, null);
}

export function removeProjectTracker(projectId: number, trackerId: number): void {
  getDb().prepare(
    `DELETE FROM project_trackers WHERE project_id = ? AND tracker_id = ?`
  ).run(projectId, trackerId);
  setProjectQuietTotal(projectId, null);
}

export function updateProjectTracker(
  projectId: number,
  trackerId: number,
  args: { per_item_ceiling?: number | null; position?: number }
): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (args.per_item_ceiling !== undefined) { sets.push('per_item_ceiling = ?'); values.push(args.per_item_ceiling); }
  if (args.position !== undefined) { sets.push('position = ?'); values.push(args.position); }
  if (sets.length === 0) return;
  values.push(projectId, trackerId);
  getDb().prepare(
    `UPDATE project_trackers SET ${sets.join(', ')} WHERE project_id = ? AND tracker_id = ?`
  ).run(...values);
}

/** Returns the IDs of active projects containing this tracker. Called per-scrape. */
export function getActiveProjectIdsForTracker(trackerId: number): number[] {
  const rows = getDb().prepare(
    `SELECT pt.project_id FROM project_trackers pt
     INNER JOIN projects p ON p.id = pt.project_id
     WHERE pt.tracker_id = ? AND p.status = 'active'`
  ).all(trackerId) as { project_id: number }[];
  return rows.map(r => r.project_id);
}

/**
 * Loads basket members for a project — joins project_trackers + trackers
 * with today's advice on each (db/advice.ts).
 * Sorted by position, then tracker name as a stable tiebreaker.
 */
export function getBasketMembersForProject(projectId: number): BasketMember[] {
  const rows = getDb().prepare(
    `SELECT
       t.id AS tracker_id,
       t.name AS tracker_name,
       t.last_price,
       t.status AS tracker_status,
       pt.per_item_ceiling,
       pt.position,
       -- Its tracker's store's currency (db/connection.ts store_currency).
       store_currency(COALESCE(NULLIF(t.normalized_url, ''), t.url)) AS currency
     FROM project_trackers pt
     INNER JOIN trackers t ON t.id = pt.tracker_id
     WHERE pt.project_id = ?
     ORDER BY pt.position ASC, t.name ASC`
  ).all(projectId) as Array<Omit<BasketMember, 'ai_verdict_tier' | 'ai_verdict_reason' | 'ai_verdict_reason_key' | 'price_condition' | 'price_gap'>>;
  const advice = getAdvice(rows.map(r => r.tracker_id));
  const sources = priceSources(rows.map(r => r.tracker_id));
  return rows.map(r => {
    const a = advice.get(r.tracker_id);
    return {
      ...r,
      price_condition: sources.get(r.tracker_id)!.price_condition,
      price_gap: sources.get(r.tracker_id)!.price_gap,
      ai_verdict_tier: a?.tier ?? null,
      ai_verdict_reason: a?.reason ?? null,
      ai_verdict_reason_key: a?.reasonKey ?? null,
    };
  });
}

// === Project notifications (cooldown source-of-truth + history) ===

export interface ProjectNotificationRecord {
  id: number;
  project_id: number;
  channel: string;
  basket_total: number;
  target_total: number;
  ai_commentary: string | null;
  sent_at: string;
}

export function getLastProjectNotificationForChannel(
  projectId: number,
  channel: string,
): ProjectNotificationRecord | undefined {
  return getDb().prepare(
    `SELECT * FROM project_notifications
     WHERE project_id = ? AND channel = ?
     ORDER BY sent_at DESC LIMIT 1`
  ).get(projectId, channel) as ProjectNotificationRecord | undefined;
}

export function getRecentProjectNotifications(projectId: number, limit: number): ProjectNotificationRecord[] {
  return getDb().prepare(
    `SELECT * FROM project_notifications
     WHERE project_id = ?
     ORDER BY sent_at DESC LIMIT ?`
  ).all(projectId, limit) as ProjectNotificationRecord[];
}

export function addProjectNotification(args: {
  project_id: number;
  channel: string;
  basket_total: number;
  target_total: number;
  ai_commentary: string | null;
}): void {
  getDb().prepare(
    `INSERT INTO project_notifications (project_id, channel, basket_total, target_total, ai_commentary)
     VALUES (?, ?, ?, ?, ?)`
  ).run(args.project_id, args.channel, args.basket_total, args.target_total, args.ai_commentary);
}

// === Web Push subscriptions ===

export interface WebPushSubscriptionRecord {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh_key: string;
  auth_key: string;
  device_label: string | null;
  user_agent: string | null;
  created_at: string;
  last_used_at: string | null;
}

/**
 * Subscribe a browser's push endpoint for a user. Re-subscribing on the
 * same browser returns the same endpoint, so the same user's row is kept
 * (same id) and its keys, label and user agent are refreshed.
 *
 * An endpoint already stored for a DIFFERENT user is refused: nothing
 * changes (not the owner, keys or label) and null is returned. The client
 * turns off a browser subscription that isn't the signed-in user's rather
 * than sending it, so this mostly refuses a hand-made request (or a client
 * from before that change). Moving or re-keying the row would let whoever
 * has the endpoint take over another user's device or silence it.
 *
 * Returns the subscription's id, or null when the endpoint is another user's.
 */
export function upsertWebPushSubscription(args: {
  user_id: number;
  endpoint: string;
  p256dh_key: string;
  auth_key: string;
  device_label: string | null;
  user_agent: string | null;
}): number | null {
  // The WHERE makes the conflict update a no-op for another user's row,
  // so the check and the write are one statement.
  const row = getDb().prepare(
    `INSERT INTO web_push_subscriptions
       (user_id, endpoint, p256dh_key, auth_key, device_label, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       p256dh_key = excluded.p256dh_key,
       auth_key = excluded.auth_key,
       device_label = excluded.device_label,
       user_agent = excluded.user_agent
     WHERE web_push_subscriptions.user_id = excluded.user_id
     RETURNING id`
  ).get(args.user_id, args.endpoint, args.p256dh_key, args.auth_key, args.device_label, args.user_agent) as { id: number } | undefined;
  return row?.id ?? null;
}

export function getActiveWebPushSubscriptionsForUser(userId: number): WebPushSubscriptionRecord[] {
  return getDb().prepare(
    `SELECT * FROM web_push_subscriptions WHERE user_id = ? ORDER BY created_at ASC`
  ).all(userId) as WebPushSubscriptionRecord[];
}

export function getWebPushSubscriptionById(id: number): WebPushSubscriptionRecord | undefined {
  return getDb().prepare(
    `SELECT * FROM web_push_subscriptions WHERE id = ?`
  ).get(id) as WebPushSubscriptionRecord | undefined;
}

export function deleteWebPushSubscription(id: number): void {
  getDb().prepare(`DELETE FROM web_push_subscriptions WHERE id = ?`).run(id);
}

/** Used by the firer to clean up stale endpoints when web-push returns 410/404. */
export function deleteWebPushSubscriptionByEndpoint(endpoint: string): void {
  getDb().prepare(`DELETE FROM web_push_subscriptions WHERE endpoint = ?`).run(endpoint);
}

export function updateWebPushLastUsedAt(id: number): void {
  getDb().prepare(
    `UPDATE web_push_subscriptions SET last_used_at = datetime('now') WHERE id = ?`
  ).run(id);
}

// === Public product slugs (anonymous /p/<slug> pages) ===

export interface PublicProductSlug {
  slug: string;
  normalized_url: string;
  /** The title a scrape read from the store's page (migration v34); NULL
   *  until one has. The only name a public surface may show, never a
   *  user's tracker name (the old display_name column is left empty). */
  product_title: string | null;
  created_at: number;
  // The tracker the page follows (migration v24). NULL for pages whose
  // tracker was deleted; those fall back to normalized_url.
  tracker_id: number | null;
}

/**
 * INSERT-OR-IGNORE a public page for a normalized URL. The page gets a slug
 * from the product key alone (no title yet, and never the tracker's name:
 * that is the user's own label); its first scraped title renames it
 * (db/tracker-title.ts). An existing page for the key is returned unchanged.
 * Returns null when normalized_url is empty (callers skip pages then), and
 * for a private item, which has no page (db/private-items.ts).
 */
export function createSlugForUrl(
  normalized_url: string | null | undefined,
  tracker_id: number | null = null,
): PublicProductSlug | null {
  if (!normalized_url) return null;
  if (tracker_id !== null && isPrivateItemId(tracker_id)) return null;
  const db = getDb();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO public_product_slugs (slug, normalized_url, display_name, created_at, tracker_id)
     VALUES (?, ?, '', ?, ?)`,
  );
  const hasPage = db.prepare('SELECT 1 FROM public_product_slugs WHERE normalized_url = ?');
  const isOldSlug = db.prepare('SELECT 1 FROM public_product_slug_redirects WHERE old_slug = ?');
  // A longer hash only if another product's page already holds the slug, or
  // an old link still redirects from it (this key's earlier page was re-keyed
  // and renamed, e.g. a short link the store resolved).
  for (let extra = 0; extra <= 12 && !hasPage.get(normalized_url); extra += 4) {
    const slug = untitledSlug(normalized_url, extra);
    if (isOldSlug.get(slugRedirectKey(slug))) continue;
    insert.run(slug, normalized_url, Date.now(), tracker_id);
  }
  if (!hasPage.get(normalized_url)) {
    logger.warn({ trackerId: tracker_id, keyLength: normalized_url.length }, 'No free slug for a public page; the product has none');
    return null;
  }
  // An existing page for this product whose tracker is gone adopts the new
  // tracker, so the page follows it from now on.
  if (tracker_id !== null) {
    db.prepare(
      `UPDATE public_product_slugs SET tracker_id = ? WHERE normalized_url = ? AND tracker_id IS NULL`,
    ).run(tracker_id, normalized_url);
  }
  return getDb().prepare(
    `SELECT slug, normalized_url, product_title, created_at, tracker_id
     FROM public_product_slugs WHERE normalized_url = ?`,
  ).get(normalized_url) as PublicProductSlug | null;
}

/**
 * Where an old slug now lives: a page's slug changes when its first title
 * arrives, and every page's label-bearing slug was replaced in migration
 * v34. Old slugs answer with a 301 to the current one. Null if unknown, or
 * if a live page holds the slug (a live page always wins over an old link).
 * Old slugs are stored keyed-hashed (slugRedirectKey), so the lookup hashes.
 */
export function getSlugRedirect(oldSlug: string): string | null {
  const row = getDb().prepare(
    `SELECT r.slug FROM public_product_slug_redirects r
      WHERE r.old_slug = ?
        AND NOT EXISTS (SELECT 1 FROM public_product_slugs p WHERE p.slug = ?)`,
  ).get(slugRedirectKey(oldSlug), oldSlug) as { slug: string } | undefined;
  return row?.slug ?? null;
}

/**
 * A slug row plus the key its page shows data for. Pages are bound to a
 * tracker (migration v24), so `key` is that tracker's CURRENT
 * normalized_url: when the scheduler re-keys the tracker after a redirect
 * the page follows it instead of going blank. Falls back to the slug's own
 * stored key when the tracker is gone.
 */
export interface ResolvedPublicProduct extends PublicProductSlug {
  key: string;
  /** The bound tracker's URL, else the oldest tracker's with the same key.
   *  Raw user input: clean it (publicProductUrl) before showing it. */
  tracker_url: string | null;
}

export function getProductBySlug(slug: string): ResolvedPublicProduct | null {
  const row = getDb().prepare(
    `SELECT pps.slug, pps.normalized_url, pps.product_title, pps.created_at, pps.tracker_id,
            COALESCE(t.normalized_url, pps.normalized_url) AS key,
            COALESCE(t.url, (SELECT o.url FROM trackers o WHERE o.normalized_url = pps.normalized_url AND ${publicItemSql('o')}
                              ORDER BY o.id LIMIT 1)) AS tracker_url
       FROM public_product_slugs pps
       LEFT JOIN trackers t ON t.id = pps.tracker_id AND ${publicItemSql('t')}
      WHERE pps.slug = ?`,
  ).get(slug) as ResolvedPublicProduct | undefined;
  return row ?? null;
}

export function getSlugByNormalizedUrl(normalized_url: string): string | null {
  const row = getDb().prepare(
    `SELECT slug FROM public_product_slugs WHERE normalized_url = ?`,
  ).get(normalized_url) as { slug: string } | undefined;
  return row?.slug ?? null;
}

/** The public page for a tracker: the one bound to it, else the one for its key. None for a private item. */
export function getSlugForTracker(trackerId: number, normalized_url: string | null): string | null {
  if (isPrivateItemId(trackerId)) return null;
  const bound = getDb().prepare(
    `SELECT slug FROM public_product_slugs WHERE tracker_id = ? ORDER BY created_at ASC LIMIT 1`,
  ).get(trackerId) as { slug: string } | undefined;
  if (bound) return bound.slug;
  return normalized_url ? getSlugByNormalizedUrl(normalized_url) : null;
}

/**
 * Every slug that still has data behind it, ordered oldest-first. Powers
 * the sitemap.xml handler. A slug is orphaned (and left out) when its
 * tracker is gone and no other tracker shares its stored key. Kept narrow
 * on purpose — no display name, no URL — sitemap only needs the slug +
 * creation time.
 */
export function listAllSlugs(): Array<{ slug: string; created_at: number }> {
  return getDb().prepare(
    `SELECT pps.slug, pps.created_at FROM public_product_slugs pps
      WHERE pps.product_title IS NOT NULL -- an unnamed page isn't worth indexing yet
        AND (EXISTS (SELECT 1 FROM trackers t WHERE t.id = pps.tracker_id AND ${publicItemSql('t')})
             OR EXISTS (SELECT 1 FROM trackers t WHERE t.normalized_url = pps.normalized_url AND ${publicItemSql('t')}))
      ORDER BY pps.created_at ASC`,
  ).all() as Array<{ slug: string; created_at: number }>;
}

// === Public product aggregates (cross-user, daily-MIN) ===

/**
 * Daily-MIN price history for a normalized URL across ALL users. Aggregated
 * by date so a user can't infer per-scrape timing of any other user. Counts
 * only prices read on that product's own page (page_key, migration v37), so
 * a tracker's other sellers (another site, another product) never show
 * here, only from sellers that still exist, and only prices read by a
 * strategy that counts publicly (lib/public-sources.ts), never a private
 * item's (db/private-items.ts). Empty array when there are none.
 */
export function getDailyMinHistoryForNormalizedUrl(
  normalized_url: string,
  startMs?: number,
): Array<{ date: string; price: number }> {
  const db = getDb();
  if (startMs !== undefined) {
    const startIso = new Date(startMs).toISOString();
    return db.prepare(`
      SELECT DATE(ph.scraped_at) AS date, MIN(ph.price) AS price
      FROM price_history ph
      WHERE ph.page_key = ? AND ph.tracker_url_id IS NOT NULL AND ${publicSourceSql('ph.source')} AND ${ofPublicItemSql('ph')} AND ph.scraped_at >= ?
      GROUP BY DATE(ph.scraped_at)
      ORDER BY DATE(ph.scraped_at) ASC
    `).all(normalized_url, startIso) as Array<{ date: string; price: number }>;
  }
  return db.prepare(`
    SELECT DATE(ph.scraped_at) AS date, MIN(ph.price) AS price
    FROM price_history ph
    WHERE ph.page_key = ? AND ph.tracker_url_id IS NOT NULL AND ${publicSourceSql('ph.source')} AND ${ofPublicItemSql('ph')}
    GROUP BY DATE(ph.scraped_at)
    ORDER BY DATE(ph.scraped_at) ASC
  `).all(normalized_url) as Array<{ date: string; price: number }>;
}

/**
 * The lowest current price of any seller, any user, whose last price was
 * read on this product's own page (page_key) by a strategy that counts
 * publicly (last_source, lib/public-sources.ts), or null. Public pages use
 * it, and the signed-in "community low" with newOnly when only new prices
 * count for the item (db/counting.ts).
 * TODO(debt): on public pages every condition counts (used, refurbished...);
 * tasks/todo.md.
 */
function lowestCurrentPriceOnPage(normalized_url: string, newOnly: boolean = false): number | null {
  const row = getDb().prepare(
    `SELECT MIN(s.last_price) AS low FROM tracker_urls s
      WHERE s.page_key = ? AND s.last_price IS NOT NULL AND ${publicSourceSql('s.last_source')} AND ${ofPublicItemSql('s')}
        ${newOnly ? "AND s.condition = 'new'" : ''}`,
  ).get(normalized_url) as { low: number | null };
  return row.low ?? null;
}

/**
 * The user's own tracker matching a normalized URL, if any. Used by the
 * share-target dedup check (phase 2): sharing an already-tracked product
 * jumps to its detail page instead of the add form.
 */
export function getTrackerIdByNormalizedUrl(normalizedUrl: string, userId: number): number | null {
  const row = getDb().prepare(
    'SELECT id FROM trackers WHERE normalized_url = ? AND user_id = ? LIMIT 1',
  ).get(normalizedUrl, userId) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * Latest record-low tier per tracker within the last 48h, for the dashboard
 * "All-time low / 90-day low" chips (deal-intelligence phase 1). One query
 * for the whole list view; a chip disappears on its own as the notification
 * ages out of the window.
 */
export function getRecentLowTiers(userId?: number): Map<number, string> {
  const rows = getDb().prepare(`
    SELECT n.tracker_id, n.alert_type, MAX(n.sent_at)
    FROM notifications n
    INNER JOIN trackers t ON t.id = n.tracker_id
    WHERE n.alert_type LIKE 'low_%'
      AND n.sent_at >= datetime('now', '-48 hours') AND ${alertCountsSql('n', 't')}
      ${userId !== undefined ? 'AND t.user_id = @userId' : ''}
    GROUP BY n.tracker_id
  `).all(userId !== undefined ? { userId } : {}) as Array<{ tracker_id: number; alert_type: string }>;
  return new Map(rows.map(r => [r.tracker_id, r.alert_type]));
}

/**
 * Daily-minimum price history for ONE tracker, from the stores that count
 * (db/counting.ts), removed ones included: a store being removed doesn't make
 * an ordinary price a record low. What record-low alerts compare with.
 */
export function getDailyMinHistoryForTracker(
  trackerId: number,
): Array<{ date: string; price: number }> {
  return getDb().prepare(`
    SELECT DATE(ph.scraped_at) AS date, MIN(ph.price) AS price
    FROM price_history ph
    WHERE ph.tracker_id = ?
      AND ph.price > 0
      -- The tracker's currency only: another store's prices can't be compared.
      AND ph.currency = ?
      AND ${labelCountsSql('ph')}
    GROUP BY DATE(ph.scraped_at)
    ORDER BY DATE(ph.scraped_at) ASC
  `).all(trackerId, currencyOfTracker(trackerId)) as Array<{ date: string; price: number }>;
}

/**
 * Every figure counts only prices read on this product's own page
 * (page_key) by a strategy that counts publicly (lib/public-sources.ts).
 */
export interface PublicProductStats {
  /** MIN(last_price) across sellers whose last price was read on this page, or null. */
  lowest_current_price: number | null;
  /** MIN(price) across the price rows read on this page, or null. */
  lowest_ever_price: number | null;
  /** Price rows read on this page. */
  sample_count: number;
  /** ISO date (YYYY-MM-DD) of the first observation, or null if no history. */
  first_observed: string | null;
}

export function getStatsForNormalizedUrl(normalized_url: string): PublicProductStats {
  const db = getDb();
  const history = db.prepare(`
    SELECT
      MIN(ph.price) AS lowest_ever,
      COUNT(*) AS sample_count,
      MIN(DATE(ph.scraped_at)) AS first_observed
    FROM price_history ph
    WHERE ph.page_key = ? AND ph.tracker_url_id IS NOT NULL AND ${publicSourceSql('ph.source')} AND ${ofPublicItemSql('ph')}
  `).get(normalized_url) as { lowest_ever: number | null; sample_count: number; first_observed: string | null };

  return {
    lowest_current_price: lowestCurrentPriceOnPage(normalized_url),
    lowest_ever_price: history.lowest_ever ?? null,
    sample_count: history.sample_count ?? 0,
    first_observed: history.first_observed ?? null,
  };
}

// === Community deal feed ===

/**
 * One entry in the public anonymous community deal feed at /deals. Sourced
 * from `notifications` (a notification fired = "the user's threshold was
 * beaten") joined to `public_product_slugs` for stable links to /p/<slug>.
 *
 * Privacy: NO user_id, NO tracker_id, NO usernames — only the product +
 * the price/threshold pair that fired and a coarse hours-ago timestamp.
 */
export interface DealFeedEntry {
  slug: string;
  display_name: string;
  current_price: number;
  threshold_price: number;
  drop_pct: number;
  hours_ago: number;
  normalized_url: string;
}

/**
 * Build the community deal feed: most-recent threshold-beating notification
 * per product, across users opted in via the `share_in_deal_feed` setting,
 * over the last 7 days, sorted by drop-pct desc.
 *
 * Implementation note: a simple `GROUP BY pps.slug HAVING n.id = MAX(n.id)`
 * on the joined rows is unreliable in SQLite when other (non-aggregated)
 * columns from `n` appear in the SELECT — the engine is allowed to pick any
 * row of the group for those bare columns. We instead pre-filter to the set
 * of "max id per tracker" notifications BEFORE the joins, which guarantees
 * one row per tracker (and therefore per product, given the tracker→
 * normalized_url→slug fan-in).
 */
export function getCommunityDealFeed(limit: number = 50): DealFeedEntry[] {
  const rows = getDb().prepare(`
    SELECT pps.slug,
           pps.product_title AS display_name,
           pps.normalized_url,
           n.price AS current_price,
           n.threshold_price,
           (n.threshold_price - n.price) * 1.0 / n.threshold_price AS drop_pct,
           CAST((julianday('now') - julianday(n.sent_at)) * 24 AS INTEGER) AS hours_ago
      FROM notifications n
      JOIN trackers t ON t.id = n.tracker_id
      -- The page the alert's price was read on (page_key, v37), not the
      -- tracker's key: a tracker's seller on another site alerts only on
      -- that site's page.
      JOIN public_product_slugs pps ON pps.normalized_url = n.page_key
      JOIN settings s ON s.user_id = t.user_id
                     AND s.key = 'share_in_deal_feed'
                     AND s.value = 'true'
     -- A deal is an alert at or below its threshold. Restock and record-low
     -- alerts fire at any price yet store the tracker's threshold, so one
     -- above the target read as a deal "-31% below threshold". (A restock at
     -- or below the target is a deal.) A price of 0 is a failed read from
     -- before cron's zero-price gate, not a "100% below" deal.
     -- The week filter inside the subquery gives the same rows (a tracker
     -- whose latest deal is older is dropped by the outer filter anyway) but
     -- lets it read only the last week through idx_notifications_sent_at.
     -- The + in "+tracker_id" keeps the planner off idx_notifications_tracker_id,
     -- which it otherwise picks (no ANALYZE stats) to scan every alert.
     -- Latest deal per tracker and page. An alert whose seller was deleted
     -- (tracker_url_id NULL), that has no page key, or whose price came from
     -- a strategy that doesn't count publicly (lib/public-sources.ts) isn't
     -- counted, nor does it hide an older deal that does.
     WHERE n.id IN (SELECT MAX(id) FROM notifications
                     WHERE threshold_price > 0
                       AND price > 0
                       AND price <= threshold_price
                       AND sent_at >= datetime('now', '-7 days')
                       AND tracker_url_id IS NOT NULL
                       AND page_key IS NOT NULL
                       AND ${publicSourceSql('source')}
                     GROUP BY +tracker_id, page_key)
       AND n.sent_at >= datetime('now', '-7 days')
       -- Named only by a scraped title: no title yet, not listed.
       AND pps.product_title IS NOT NULL
       -- Whatever its owner shares: never a private item (db/private-items.ts).
       AND ${publicItemSql('t')}
     GROUP BY pps.slug
     HAVING n.id = MAX(n.id)
     ORDER BY drop_pct DESC, n.sent_at DESC
     LIMIT ?
  `).all(limit) as DealFeedEntry[];
  // Public output: never a stored key with share parameters in it.
  return rows.map(r => ({
    ...r,
    normalized_url: publicProductKey(r.normalized_url),
  }));
}

// === Wishlist / gift mode (migration v16) ===

/**
 * Generate or return the user's existing wishlist share token. Idempotent —
 * a user that already has a token gets the same one back; first-time callers
 * get a freshly-generated `wl_<32>` value.
 *
 * Token format: `wl_` + 32 base64url chars (24 random bytes → 32 chars).
 * 192 bits of entropy makes brute-force enumeration infeasible.
 */
export function generateOrGetWishlistShareToken(userId: number): string {
  const existing = getDb().prepare(
    'SELECT wishlist_share_token FROM users WHERE id = ?',
  ).get(userId) as { wishlist_share_token: string | null } | undefined;
  if (existing?.wishlist_share_token) return existing.wishlist_share_token;
  const token = 'wl_' + randomBytes(24).toString('base64url');
  getDb().prepare(
    'UPDATE users SET wishlist_share_token = ? WHERE id = ?',
  ).run(token, userId);
  return token;
}

/**
 * Replace the user's existing share token with a freshly-generated one.
 * Anyone holding the old link will hit a 404 on next request — by design.
 */
export function rotateWishlistShareToken(userId: number): string {
  const token = 'wl_' + randomBytes(24).toString('base64url');
  getDb().prepare(
    'UPDATE users SET wishlist_share_token = ? WHERE id = ?',
  ).run(token, userId);
  return token;
}

/**
 * Look up a user by their wishlist share token. Returns null on miss
 * (unknown / rotated / never-generated) so the route layer can 404 cleanly.
 */
export function getUserByWishlistToken(
  token: string,
): { id: number; display_name: string } | null {
  const row = getDb().prepare(
    'SELECT id, display_name FROM users WHERE wishlist_share_token = ?',
  ).get(token) as { id: number; display_name: string } | undefined;
  return row ?? null;
}

/**
 * Toggle the per-tracker is_wishlisted flag. Ownership-scoped — a user can
 * only flip their own trackers. Returns true on success, false on miss
 * (unknown id OR cross-user request — the route returns 404 either way).
 */
export function setTrackerWishlistFlag(
  trackerId: number,
  userId: number,
  isWishlisted: boolean,
): boolean {
  const result = getDb().prepare(
    'UPDATE trackers SET is_wishlisted = ? WHERE id = ? AND user_id = ?',
  ).run(isWishlisted ? 1 : 0, trackerId, userId);
  return result.changes > 0;
}

/**
 * Owner-side wishlist view. Returns the trackers this user has flagged as
 * wishlisted, ordered by name. Deliberately DOES NOT join wishlist_claims —
 * the owner stays surprise-blind. The dedicated public endpoint exposes
 * claim status to gift-givers; this helper is for the owner UI only.
 */
export function getOwnerWishlist(userId: number): Tracker[] {
  return getDb().prepare(
    `SELECT * FROM trackers WHERE user_id = ? AND is_wishlisted = 1 ORDER BY name`,
  ).all(userId) as Tracker[];
}

/** The longest name for guests, as the page's own maxLength counts it. */
export const WISHLIST_NAME_MAX = 60;

/**
 * The name guests see on the owner's wishlist, '' for none ("A Wishlist").
 * Its own setting, wishlist_name. Until the owner has saved one, it is what
 * guests saw before there was a setting: the account's name, if that is
 * shared with other users.
 */
export function wishlistGuestName(owner: { id: number; display_name: string }): string {
  return getSetting('wishlist_name', owner.id)
    ?? (getSetting('share_display_name', owner.id) === 'true' ? owner.display_name : '');
}

/**
 * One row of the public wishlist GET response. Carries only the fields safe
 * to expose to anonymous gift-givers: name, URL (so they can buy from the
 * retailer), current low price, AI verdict pill, and claim status. NO
 * threshold_price (that's the owner's private "buy under $X" target —
 * leaking it could be embarrassing).
 */
export interface PublicWishlistItem {
  tracker_id: number;
  name: string;
  /** Null when no store counts: a guest isn't sent to a refurbished one unasked. */
  url: string | null;
  last_price: number | null;
  ai_verdict_tier: 'BUY' | 'WAIT' | 'HOLD' | null;
  ai_verdict_reason: string | null;
  /** Absent from the owner's own view. */
  is_claimed?: boolean;
  /** The store's currency (lib/currency.ts), from the item's key, else its link. */
  currency: string;
  /** The label of the store whose price is shown; the link is that store's. */
  price_condition: TrackerUrlCondition | null;
  /** No new store has it now (db/counting.ts PriceSource); last_price is then null. */
  no_new_price: boolean;
  /** Every store that counts is known to have none (knownSoldOut). */
  out_of_stock: boolean;
}

/**
 * Resolve a public-facing wishlist by share token. Returns the name guests
 * see (null for none) and a list of items with claim status. Null when the token doesn't match
 * a user — route layer 404s without leaking existence.
 *
 * `viewerId` is the signed-in user asking, or null for a guest. For the
 * owner (`own_list`) claims aren't read at all, so nothing in the answer
 * can depend on them.
 */
export function getPublicWishlistByToken(
  token: string,
  viewerId: number | null = null,
): { guest_name: string | null; own_list: boolean; items: PublicWishlistItem[] } | null {
  const owner = getUserByWishlistToken(token);
  if (!owner) return null;
  const ownList = viewerId === owner.id;
  const rows = getDb().prepare(`
    SELECT id AS tracker_id, name, url, last_price, normalized_url
    FROM trackers
    WHERE user_id = ? AND is_wishlisted = 1
    ORDER BY name
  `).all(owner.id) as Array<Pick<PublicWishlistItem, 'tracker_id' | 'name' | 'last_price'> & {
    url: string;
    normalized_url: string | null;
  }>;
  const claimed = ownList ? null : new Set((getDb().prepare(`
    SELECT c.tracker_id FROM wishlist_claims c JOIN trackers t ON t.id = c.tracker_id
    WHERE t.user_id = ?
  `).all(owner.id) as { tracker_id: number }[]).map(c => c.tracker_id));
  // Worked out now, never the stored verdict: an old one's reason was written
  // by a model that had seen the owner's target. Nothing while still
  // gathering prices, which is no news to a guest.
  const advice = getAdvice(rows.map(r => r.tracker_id));
  const adviceFor = (id: number) => {
    const a = advice.get(id);
    const says = a && a.reasonKey !== 'gathering_data' ? a : null;
    return { ai_verdict_tier: says?.tier ?? null, ai_verdict_reason: says?.reason ?? null };
  };
  // The link is the store's whose price is shown. With no price, the first
  // store that counts, and none when no store does.
  const sources = priceSources(rows.map(r => r.tracker_id));
  const firstCounted = getDb().prepare(`
    SELECT s.url FROM tracker_urls s JOIN trackers t ON t.id = s.tracker_id
    WHERE s.tracker_id = ? AND ${storeCountsSql('s', 't')} ORDER BY s.position LIMIT 1
  `);
  const storeFor = (r: { tracker_id: number; url: string; last_price: number | null }): Pick<PublicWishlistItem, 'url' | 'last_price' | 'price_condition' | 'no_new_price'> => {
    const { price_url, price_condition, price_gap }: PriceSource = sources.get(r.tracker_id)!;
    const url = price_gap === 'no_new_store' ? null
      : price_url ?? (firstCounted.get(r.tracker_id) as { url: string } | undefined)?.url ?? r.url;
    return price_gap
      ? { url, last_price: null, price_condition: null, no_new_price: true }
      : { url, last_price: r.last_price, price_condition, no_new_price: false };
  };
  const soldOut = knownSoldOut(rows.map(r => r.tracker_id));
  return {
    guest_name: wishlistGuestName(owner) || null,
    own_list: ownList,
    // The key isn't sent (the page shows the link); only its currency is.
    items: rows.map(({ normalized_url, ...r }) => ({
      ...r,
      ...storeFor(r),
      ...adviceFor(r.tracker_id),
      ...(claimed && { is_claimed: claimed.has(r.tracker_id) }),
      currency: storeCurrency(normalized_url, r.url),
      out_of_stock: soldOut.has(r.tracker_id),
    })),
  };
}

/**
 * Claim a wishlist item. Returns the new claim_token on success or
 * { error: 'already_claimed' } if any row already exists. The simple
 * "any-claim wins" rule is intentional — there's no "second claim from a
 * different person" semantics; first-come gets it, others see "already
 * claimed by someone."
 */
export function createWishlistClaim(
  trackerId: number,
): { claim_token: string } | { error: 'already_claimed' } {
  const existing = getDb().prepare(
    'SELECT id FROM wishlist_claims WHERE tracker_id = ?',
  ).get(trackerId);
  if (existing) return { error: 'already_claimed' };
  const claim_token = 'wc_' + randomBytes(24).toString('base64url');
  getDb().prepare(
    'INSERT INTO wishlist_claims (tracker_id, claim_token, claimed_at) VALUES (?, ?, ?)',
  ).run(trackerId, claim_token, Date.now());
  return { claim_token };
}

/**
 * Release a claim. Requires the matching claim_token (the one returned at
 * claim creation, saved in the claimer's localStorage). Returns false if no
 * row matched the (tracker_id, claim_token) pair so the route layer 404s
 * without leaking whether the wrong token vs. wrong tracker caused the miss.
 */
export function deleteWishlistClaim(
  trackerId: number,
  claimToken: string,
): boolean {
  const result = getDb().prepare(
    'DELETE FROM wishlist_claims WHERE tracker_id = ? AND claim_token = ?',
  ).run(trackerId, claimToken);
  return result.changes > 0;
}

/**
 * True iff this tracker is currently flagged as wishlisted AND owned by
 * `userId`. The public claim endpoint uses this to verify a (token, tracker)
 * pair before creating a claim row — prevents claiming someone else's
 * non-wishlisted tracker by guessing IDs.
 */
export function isTrackerInUsersWishlist(
  trackerId: number,
  userId: number,
): boolean {
  const row = getDb().prepare(
    'SELECT is_wishlisted FROM trackers WHERE id = ? AND user_id = ?',
  ).get(trackerId, userId) as { is_wishlisted: number } | undefined;
  return !!row && row.is_wishlisted === 1;
}

// --- Purchases (migration v18) ---

/**
 * Log a purchase against a tracker. Snapshots first_price from the earliest
 * price_history row (the price we first saw this product at). If no history
 * exists, falls back to tracker.last_price; last resort, uses purchase_price
 * itself so first_price is never NULL.
 *
 * When opts.keep_watching is false, the tracker's status moves to
 * 'purchased' — the scheduler then excludes it from scrape candidates (see
 * getDueTrackerUrls). keep_watching=true leaves the tracker active so the
 * user can buy the same item again at a better price later.
 */
export function createPurchase(
  tracker_id: number,
  input: PurchaseInput,
  opts: { keep_watching: boolean },
): Purchase {
  const db = getDb();
  const tracker = getTrackerById(tracker_id);
  if (!tracker) throw new Error(`tracker not found: ${tracker_id}`);

  // Earliest observed price — the column on price_history is `scraped_at` —
  // in the purchase's currency (its seller's, else its tracker's, as
  // listPurchases shows it), so "saved" never compares two currencies.
  // From the stores that count, unless it was bought from one that doesn't;
  // removed ones too, since that was the price then.
  const seller = input.tracker_url_id != null
    ? db.prepare('SELECT url, page_key, condition FROM tracker_urls WHERE id = ? AND tracker_id = ?').get(input.tracker_url_id, tracker_id) as
      | { url: string; page_key: string | null; condition: TrackerUrlCondition }
      | undefined
    : undefined;
  const fromUncounted = seller !== undefined && !storeCounts(tracker, seller);
  const currency = seller ? storeCurrency(seller.page_key, seller.url) : storeCurrency(tracker.normalized_url, tracker.url);
  const earliest = db.prepare(
    `SELECT ph.price FROM price_history ph WHERE ph.tracker_id = ? AND ph.currency = ?
       AND ${fromUncounted ? sameProductSql('ph') : labelCountsSql('ph')}
     ORDER BY ph.scraped_at ASC, ph.id ASC LIMIT 1`,
  ).get(tracker_id, currency) as { price: number } | undefined;

  let first_price: number;
  if (earliest) {
    first_price = earliest.price;
  } else if (tracker.last_price != null) {
    first_price = tracker.last_price;
  } else {
    first_price = input.purchase_price;
  }

  const purchased_at = input.purchased_at ?? new Date().toISOString();
  const quantity = input.quantity ?? 1;
  const tracker_url_id = input.tracker_url_id ?? null;

  const row = db.prepare(
    `INSERT INTO purchases (tracker_id, tracker_url_id, purchase_price, quantity, first_price, purchased_at)
     VALUES (?, ?, ?, ?, ?, ?)
     RETURNING *`,
  ).get(
    tracker_id,
    tracker_url_id,
    input.purchase_price,
    quantity,
    first_price,
    purchased_at,
  ) as Purchase;

  const newStatus = opts.keep_watching ? 'active' : 'purchased';
  db.prepare(`UPDATE trackers SET status = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(newStatus, tracker_id);

  const saved = savingsForPurchase(row);
  logger.info(
    { tracker_id, purchase_id: row.id, saved, keep_watching: opts.keep_watching },
    'purchase_logged',
  );

  return row;
}

export function getPurchase(id: number): Purchase | undefined {
  return getDb()
    .prepare(`SELECT * FROM purchases WHERE id = ?`)
    .get(id) as Purchase | undefined;
}

/**
 * Paged list of purchases for a user, joined with the parent tracker for
 * display. `seller_label` is currently the seller URL — we don't yet store
 * a human-readable retailer name per seller. Sorted most-recent-first.
 */
export function listPurchases(args: {
  user_id: number;
  limit?: number;
  offset?: number;
}): { purchases: PurchaseWithTracker[]; total: number } {
  const limit = args.limit ?? 50;
  const offset = args.offset ?? 0;
  const db = getDb();

  const rows = db.prepare(
    `SELECT p.*, t.name AS tracker_name, t.url AS tracker_url, tu.url AS seller_label,
            tu.page_key AS seller_key, t.normalized_url AS tracker_key
     FROM purchases p
     JOIN trackers t ON t.id = p.tracker_id
     -- Only a seller of the purchase's own tracker is shown; a row saved
     -- before the routes checked this never shows another tracker's URL.
     LEFT JOIN tracker_urls tu ON tu.id = p.tracker_url_id AND tu.tracker_id = p.tracker_id
     WHERE t.user_id = ?
     ORDER BY p.purchased_at DESC, p.id DESC
     LIMIT ? OFFSET ?`,
  ).all(args.user_id, limit, offset) as Array<Omit<PurchaseWithTracker, 'currency'> & {
    seller_key: string | null;
    tracker_key: string | null;
  }>;

  const { total } = db.prepare(
    `SELECT COUNT(*) AS total
       FROM purchases p
       JOIN trackers t ON t.id = p.tracker_id
      WHERE t.user_id = ?`,
  ).get(args.user_id) as { total: number };

  return {
    purchases: rows.map(({ seller_key, tracker_key, ...r }) => ({
      ...r,
      currency: r.seller_label !== null
        ? storeCurrency(seller_key, r.seller_label)
        : storeCurrency(tracker_key, r.tracker_url),
    })),
    total,
  };
}

/**
 * Patch a subset of purchase fields. Missing keys are left alone. Returns
 * the updated row. No-op patches just return the current row.
 */
export function updatePurchase(
  id: number,
  patch: Partial<Pick<Purchase, 'purchase_price' | 'quantity' | 'purchased_at' | 'tracker_url_id'>>,
): Purchase {
  const db = getDb();
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.purchase_price !== undefined) { sets.push('purchase_price = ?'); values.push(patch.purchase_price); }
  if (patch.quantity       !== undefined) { sets.push('quantity = ?');       values.push(patch.quantity); }
  if (patch.purchased_at   !== undefined) { sets.push('purchased_at = ?');   values.push(patch.purchased_at); }
  if (patch.tracker_url_id !== undefined) { sets.push('tracker_url_id = ?'); values.push(patch.tracker_url_id); }
  if (sets.length === 0) return getPurchase(id)!;
  values.push(id);
  return db.prepare(
    `UPDATE purchases SET ${sets.join(', ')} WHERE id = ? RETURNING *`,
  ).get(...values) as Purchase;
}

/**
 * Delete a purchase by id. If this was the last purchase on its tracker
 * AND the tracker is currently 'purchased', revert it to 'active' so the
 * scheduler picks it back up — otherwise a user who logs and then undoes
 * a purchase ends up with a permanently paused tracker.
 */
export function deletePurchase(id: number): void {
  const db = getDb();
  const p = getPurchase(id);
  if (!p) return;
  db.prepare(`DELETE FROM purchases WHERE id = ?`).run(id);
  const remaining = db.prepare(
    `SELECT COUNT(*) AS n FROM purchases WHERE tracker_id = ?`,
  ).get(p.tracker_id) as { n: number };
  if (remaining.n === 0) {
    const { changes } = db.prepare(
      `UPDATE trackers SET status = 'active', updated_at = datetime('now')
       WHERE id = ? AND status = 'purchased'`,
    ).run(p.tracker_id);
    if (changes > 0) alertRulesResumed({ trackerId: p.tracker_id });
  }
}

/**
 * Site-wide savings rollup. Sums savingsForPurchase() across all rows.
 * Monthly buckets use the YYYY-MM prefix of purchased_at; the array is
 * sorted oldest-first so a chart can render left-to-right. Total is
 * rounded to two decimals so the footer doesn't show $123.4500001.
 * No user-scoping: this is everyone's total, for signed-in users only, so
 * without purchases of private items (db/private-items.ts).
 */
export function getSavingsSummary(): SavingsSummary {
  const db = getDb();
  // Each purchase's currency: its seller's store's, else its tracker's
  // (listPurchases' rule; store_currency is lib/currency.ts, db/connection.ts).
  const rows = db.prepare(
    `SELECT p.first_price, p.purchase_price, p.quantity, p.purchased_at,
            CASE WHEN tu.id IS NOT NULL
                 THEN store_currency(COALESCE(NULLIF(tu.page_key, ''), tu.url))
                 ELSE store_currency(COALESCE(NULLIF(t.normalized_url, ''), t.url)) END AS currency
       FROM purchases p
       LEFT JOIN trackers t ON t.id = p.tracker_id
       LEFT JOIN tracker_urls tu ON tu.id = p.tracker_url_id
      WHERE ${publicItemSql('t')}`,
  ).all() as Array<Pick<Purchase, 'first_price' | 'purchase_price' | 'quantity' | 'purchased_at'> & { currency: string }>;

  const round = (v: number): number => Math.round(v * 100) / 100;
  let earliest: string | null = null;
  const saved = new Map<string, number>();
  const byMonth = new Map<string, Map<string, number>>();

  for (const r of rows) {
    const amount = savingsForPurchase(r);
    saved.set(r.currency, (saved.get(r.currency) ?? 0) + amount);
    const months = byMonth.get(r.currency) ?? new Map<string, number>();
    const month = r.purchased_at.slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + amount);
    byMonth.set(r.currency, months);
    if (earliest === null || r.purchased_at < earliest) earliest = r.purchased_at;
  }

  const monthlyOf = (currency: string) => [...(byMonth.get(currency) ?? new Map<string, number>()).entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({ month, saved: round(v) }));
  const totals = [...saved.entries()]
    .map(([currency, v]) => ({ currency, saved: round(v) }))
    .sort((a, b) => (a.currency === 'USD' ? -1 : b.currency === 'USD' ? 1 : b.saved - a.saved));

  return {
    total_saved: round(saved.get('USD') ?? 0),
    purchase_count: rows.length,
    since: earliest,
    monthly: monthlyOf('USD'),
    totals,
    monthly_by_currency: Object.fromEntries(totals.map(t => [t.currency, monthlyOf(t.currency)])),
  };
}


