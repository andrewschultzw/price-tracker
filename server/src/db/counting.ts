/**
 * Which stores' prices count for an item: one rule, used everywhere a price
 * is shown, compared or alerted on (its owner's views; public pages count
 * every condition, see tasks/todo.md).
 *
 * trackers.count_all_conditions is the item's setting. 0 (the default): only
 * stores labelled new count. 1: refurbished, open-box and warehouse stores
 * count too. Stores that don't count are still checked and shown, labelled.
 *
 * A reading follows its store's label as it is now, so correcting a label
 * corrects that store's past too. The readings of a store that was removed,
 * or whose link was changed, keep the label it had then
 * (price_history.condition); NULL there is a store removed before migration
 * v48, counted as new.
 */
import { currencyFor } from '../lib/currency.js';
import { getDb } from './connection.js';
import { OWNER_RUNS_SQL } from './owner-runs.js';
import type { Tracker, TrackerUrl, TrackerUrlCondition } from './queries.js';

/** Whether a store's price counts for its item. */
export function storeCounts(
  tracker: { count_all_conditions: number | null },
  store: { condition: TrackerUrlCondition },
): boolean {
  return store.condition === 'new' || tracker.count_all_conditions === 1;
}

/** SQL for storeCounts, given the aliases of tracker_urls and trackers. */
export const storeCountsSql = (store: string, tracker: string): string =>
  `(${store}.condition = 'new' OR ${tracker}.count_all_conditions IS 1)`;

/**
 * SQL condition: a price_history row (by alias) counts for its item. Its
 * label counts, and it was read at a store the item has: on its link, or on
 * one it had before (price_history.replaced_link: the same product, so its
 * past goes on under the new link). A removed store's don't count, unless the
 * item has no store rows at all.
 */
export const readingCountsSql = (p: string): string => `(${labelCountsSql(p)}
    AND (${p}.tracker_url_id IS NOT NULL OR ${p}.replaced_link IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM tracker_urls ps WHERE ps.tracker_id = ${p}.tracker_id)))`;

/**
 * SQL condition: a price_history row (by alias) wasn't read on a link its
 * owner took back (replaced_links with no store). That was another product,
 * so nothing about the item's prices goes by it.
 */
export const sameProductSql = (p: string): string => `(${p}.replaced_link IS NULL
    OR ${p}.replaced_link NOT IN (SELECT id FROM replaced_links WHERE store_id IS NULL))`;

/**
 * SQL condition: the label a price_history row (by alias) was read under
 * counts, whether or not its store is still there. Used by itself only for
 * what a removal must not change: record-low alerts (a store going doesn't
 * make an ordinary price a record), how sure the AI's verdict is (which
 * channels get an alert), and the first price a purchase is measured from.
 * The stores that don't count are listed once per query, not looked up per
 * row.
 */
export const labelCountsSql = (p: string): string => `(${sameProductSql(p)} AND CASE
    WHEN ${p}.tracker_url_id IS NOT NULL THEN ${p}.tracker_url_id NOT IN (
      SELECT us.id FROM tracker_urls us JOIN trackers ut ON ut.id = us.tracker_id WHERE NOT ${storeCountsSql('us', 'ut')})
    WHEN COALESCE(${p}.condition, 'new') = 'new' THEN 1
    ELSE EXISTS (SELECT 1 FROM trackers ct WHERE ct.id = ${p}.tracker_id AND ct.count_all_conditions = 1)
  END)`;

/**
 * SQL condition: a past alert (by alias) was for a store that counts for its
 * tracker (by alias). By the label it was sent with; none, from before v48,
 * goes by the store's label now, and as new once that store is removed.
 */
export const alertCountsSql = (n: string, tracker: string): string => `(${tracker}.count_all_conditions IS 1
    OR COALESCE(${n}.condition, (SELECT ns.condition FROM tracker_urls ns WHERE ns.id = ${n}.tracker_url_id), 'new') = 'new')`;

/** A healthy store's note after a failed check by hand, which isn't counted (scheduler/cron.ts). */
export const FAILED_BY_HAND_NOTE = "The last check you asked for didn't work.";

export type TrackerAggregates = Pick<Tracker, 'last_price' | 'last_checked_at' | 'status' | 'last_error' | 'consecutive_failures'>;

/**
 * A tracker's own price and state, worked out from its stores' (at least one):
 *   - last_price    = the lowest price of the stores that count, in the
 *                     tracker's own currency (every view shows it in that
 *                     currency, so another store's would get the wrong sign);
 *                     null when none has one
 *   - last_checked_at = the newest across all stores
 *   - status        = unchanged if the tracker is 'paused' or 'purchased';
 *                     else 'active' if any store that counts is active,
 *                     'blocked' if all of them are, otherwise 'error'
 *   - last_error, consecutive_failures = of the stores that count: a working
 *                     refurbished store must not hide that the only new one
 *                     has stopped
 * An item with no store that counts takes its state from all of them.
 */
export function trackerAggregates(
  tracker: Pick<Tracker, 'url' | 'normalized_url' | 'status' | 'count_all_conditions'>,
  stores: TrackerUrl[],
): TrackerAggregates {
  const counted = stores.filter(s => storeCounts(tracker, s));
  const trackerCurrency = currencyFor(tracker.normalized_url || tracker.url);
  const prices = counted
    .filter(s => s.last_price != null && currencyFor(s.page_key || s.url) === trackerCurrency)
    .map(s => s.last_price!);
  const states = counted.length > 0 ? counted : stores;

  // 'paused' (a manual pause) and 'purchased' are tracker-level states the
  // user owns: store results never overwrite them. Before v23 a manual pause
  // was silently undone by the next Check Now, and a tracker whose stores all
  // auto-paused rolled up to 'paused', indistinguishable from a manual pause
  // and never retried.
  let status: Tracker['status'];
  if (tracker.status === 'paused' || tracker.status === 'purchased') {
    status = tracker.status;
  } else if (states.some(s => s.status === 'active')) {
    // Any live store keeps the tracker live and showing that store's price;
    // one of N being blocked or dormant shouldn't hide it.
    status = 'active';
  } else if (states.every(s => s.status === 'blocked')) {
    status = 'blocked';
  } else {
    // No live store: every one is dormant, errored or blocked (or legacy
    // paused). The tracker is broken until a retry succeeds.
    status = 'error';
  }

  // The tracker shows one store's message: a real failure first, then a
  // block, then a note (e.g. a Shopify deferral on a healthy store), so a
  // note never hides another store's error. Ties go to store order. That a
  // check by hand failed is the item's only if it did at every store.
  const failedByHand = (s: TrackerUrl) => s.last_error === FAILED_BY_HAND_NOTE;
  const withMessage = states.filter(s => s.last_error != null && (!failedByHand(s) || states.every(failedByHand))).sort((a, b) => a.position - b.position);
  const isFailing = (s: TrackerUrl) =>
    s.status === 'error' || s.status === 'dormant' || s.consecutive_failures > 0;
  const message = withMessage.find(isFailing) ?? withMessage.find(s => s.status === 'blocked') ?? withMessage[0];

  return {
    last_price: prices.length > 0 ? Math.min(...prices) : null,
    last_checked_at: stores.map(s => s.last_checked_at).filter((v): v is string => v != null).sort().pop() ?? null,
    status,
    last_error: message?.last_error ?? null,
    consecutive_failures: Math.max(...states.map(s => s.consecutive_failures)),
  };
}

/**
 * The every-start half of migration v48, for what a build without it leaves
 * behind (and for the first start with it): items with no setting get one, on
 * only when every store is something other than new; and items with a store
 * that doesn't count get their price and state worked out again, since an
 * older build takes them from every store. Sends nothing: alerts come only
 * from a store check. Once this build has written everything, it changes
 * nothing.
 */
export function settleConditionCounting(): { settings: number; prices: number } {
  const db = getDb();
  const settings = db.prepare(`
    UPDATE trackers SET count_all_conditions =
      EXISTS (SELECT 1 FROM tracker_urls s WHERE s.tracker_id = trackers.id)
      AND NOT EXISTS (SELECT 1 FROM tracker_urls s WHERE s.tracker_id = trackers.id AND s.condition = 'new')
    WHERE count_all_conditions IS NULL
  `).run().changes;
  const affected = db.prepare(`
    SELECT * FROM trackers t WHERE EXISTS (
      SELECT 1 FROM tracker_urls s WHERE s.tracker_id = t.id AND NOT ${storeCountsSql('s', 't')})
  `).all() as Tracker[];
  let prices = 0;
  for (const t of affected) {
    const now = trackerAggregates(t, db.prepare('SELECT * FROM tracker_urls WHERE tracker_id = ?').all(t.id) as TrackerUrl[]);
    if ((Object.keys(now) as Array<keyof TrackerAggregates>).every(k => now[k] === t[k])) continue;
    db.prepare(`
      UPDATE trackers SET last_price = @last_price, last_checked_at = @last_checked_at, status = @status,
        last_error = @last_error, consecutive_failures = @consecutive_failures, updated_at = datetime('now')
      WHERE id = @id
    `).run({ ...now, id: t.id });
    prices++;
  }
  return { settings, prices };
}

/** A store whose price doesn't count, for "Refurbished: $216 at that store, not counted". */
export interface UncountedStore {
  tracker_url_id: number;
  url: string;
  condition: TrackerUrlCondition;
  price: number;
}

export interface PriceSource {
  /** The store whose price is the item's: its link and label. Null when the item has no price. */
  price_url: string | null;
  price_condition: TrackerUrlCondition | null;
  /**
   * Only on an item that has stores that don't count. 'no_new_store': none
   * does. 'no_new_price': none that does is up, in stock and priced, so
   * last_price (if any) is the last one read, not one to buy at now.
   */
  price_gap: 'no_new_store' | 'no_new_price' | null;
  /** Why, for 'no_new_price': every new store is out of stock, or not. */
  price_gap_reason: 'out_of_stock' | 'unavailable' | null;
  /** The cheapest store that doesn't count, if one is up, in stock and priced in the item's currency. */
  uncounted: UncountedStore | null;
}

const NO_PRICE: PriceSource = {
  price_url: null, price_condition: null, price_gap: null, price_gap_reason: null, uncounted: null,
};

/** Where each tracker's price comes from, and what isn't counted. */
export function priceSources(trackerIds: number[]): Map<number, PriceSource> {
  const out = new Map<number, PriceSource>(trackerIds.map(id => [id, NO_PRICE]));
  if (trackerIds.length === 0) return out;
  const rows = getDb().prepare(`
    SELECT s.id, s.tracker_id, s.url, s.page_key, s.condition, s.last_price, s.status, s.availability,
           t.url AS tracker_url, t.normalized_url, ${storeCountsSql('s', 't')} AS counts
    FROM tracker_urls s JOIN trackers t ON t.id = s.tracker_id
    WHERE s.tracker_id IN (SELECT value FROM json_each(?))
    ORDER BY s.tracker_id, s.position
  `).all(JSON.stringify(trackerIds)) as Array<
    Pick<TrackerUrl, 'id' | 'tracker_id' | 'url' | 'page_key' | 'condition' | 'last_price' | 'status' | 'availability'>
    & { tracker_url: string; normalized_url: string | null; counts: 0 | 1 }>;
  const byTracker = new Map<number, typeof rows>();
  for (const r of rows) {
    const list = byTracker.get(r.tracker_id);
    if (list) list.push(r); else byTracker.set(r.tracker_id, [r]);
  }
  for (const [id, stores] of byTracker) {
    const currency = currencyFor(stores[0].normalized_url || stores[0].tracker_url);
    const priced = stores.filter(s => s.last_price !== null && currencyFor(s.page_key || s.url) === currency);
    // The first of the cheapest: stores are in their order, and the sort is stable.
    const cheapest = (list: typeof rows) => [...list].sort((a, b) => a.last_price! - b.last_price!)[0];
    const live = (s: (typeof rows)[number]) => s.status === 'active' && s.availability !== 'out_of_stock';
    const counted = stores.filter(s => s.counts);
    const shown = cheapest(priced.filter(s => s.counts));
    const other = cheapest(priced.filter(s => !s.counts && live(s)));
    const gap = counted.length === stores.length ? null
      : counted.length === 0 ? 'no_new_store'
        : priced.some(s => s.counts && live(s)) ? null : 'no_new_price';
    out.set(id, {
      price_url: shown?.url ?? null,
      price_condition: shown?.condition ?? null,
      price_gap: gap,
      price_gap_reason: gap !== 'no_new_price' ? null
        : counted.every(s => s.availability === 'out_of_stock') ? 'out_of_stock' : 'unavailable',
      uncounted: other ? { tracker_url_id: other.id, url: other.url, condition: other.condition, price: other.last_price! } : null,
    });
  }
  return out;
}

/**
 * Which of these items are known to be sold out: every store that counts said
 * "out of stock" at its last check, and is still being checked. A store keeps
 * the stock it had when that stops being known, so these don't count:
 *   - a store whose last check failed or was put off, by hand (its note) or not;
 *   - an item, or an owner, whose checks are paused;
 *   - a store not checked for its interval and two days more, whatever the reason;
 *   - a store handed to the patient browser, which clears its failures, until
 *     that has checked it: its last check then came after a load, by a day at
 *     most (a page may wait on a person).
 */
export function knownSoldOut(trackerIds: number[]): Set<number> {
  const rows = getDb().prepare(`
    SELECT t.id FROM trackers t JOIN tracker_urls s ON s.tracker_id = t.id AND ${storeCountsSql('s', 't')}
    WHERE t.id IN (SELECT value FROM json_each(@ids)) AND t.status = 'active' AND ${OWNER_RUNS_SQL}
    GROUP BY t.id
    HAVING MIN(s.availability = 'out_of_stock' AND s.status = 'active' AND s.consecutive_failures = 0
      AND s.last_error IS NULL
      AND s.last_checked_at IS NOT NULL
      AND julianday(@now) - julianday(s.last_checked_at) <= 2 + t.check_interval_minutes / 1440.0
      AND (s.fetch_via <> 'browser_box' OR EXISTS (SELECT 1 FROM browser_box_loads l
        WHERE l.tracker_url_id = s.id
          AND l.at_ms BETWEEN (strftime('%s', s.last_checked_at) - 86400) * 1000 AND strftime('%s', s.last_checked_at) * 1000 + 999))) = 1
  `).all({ ids: JSON.stringify(trackerIds), now: new Date().toISOString() }) as { id: number }[];
  return new Set(rows.map(r => r.id));
}

/** Tracker rows with where their price comes from (PriceSource). */
export function withPriceSource<T extends { id: number }>(rows: T[]): Array<T & PriceSource> {
  const sources = priceSources(rows.map(r => r.id));
  return rows.map(r => ({ ...r, ...(sources.get(r.id) ?? NO_PRICE) }));
}
