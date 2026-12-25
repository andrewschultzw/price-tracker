/**
 * What is wrong with a store or an item, for its owner's pages: one rule for
 * whether a failure sorts itself out or needs a person, and when the store
 * is really checked next. The words are the client's (lib/problem.ts there).
 */
import { failureKindOf, type FailureKind } from '../scraper/failure-kind.js';
import { shopifyBackoffUntil } from '../scraper/shopify-pool.js';
import { usesShopifyPool } from '../scraper/shopify.js';
import { config } from '../config.js';
import { getDb } from './connection.js';
import { storeCounts } from './counting.js';
import type { Tracker, TrackerUrl } from './queries.js';

export interface StoreProblem {
  /** Why the last check failed; 'unknown' for a failure from before kinds were kept. */
  kind: Exclude<FailureKind, 'left_shop'> | 'unknown';
  /** With 'no_price': the link led to another shop. Not a kind of its own here, since pages of an older build have no words for one. */
  left_shop?: true;
  /** Waiting won't fix it (or hasn't): the owner is asked to do something. */
  needs_you: boolean;
  /** Whether we check it again by ourselves. */
  retries: boolean;
  /**
   * When, as the scheduler will (ISO 8601). Null when it isn't retried, or
   * when the time isn't known: the patient browser picks its own.
   */
  next_check_at: string | null;
}

export interface ItemProblem {
  /**
   * Set when none of the stores whose prices count can be read: the problem
   * to show for the item. The first that needs its owner, else the first;
   * retries and next_check_at (the earliest) are of them all.
   */
  problem: StoreProblem | null;
  /** How many of its stores need their owner, whether or not others work. */
  stores_needing_you: number;
}

type StoreRow = Pick<TrackerUrl,
  'url' | 'status' | 'last_error' | 'consecutive_failures' | 'failure_kind' | 'dormant_step' | 'next_retry_at' | 'last_checked_at' | 'fetch_via'>;
type ItemRow = Pick<Tracker,
  'status' | 'check_interval_minutes' | 'jitter_minutes' | 'doorbuster_start_at' | 'doorbuster_end_at' | 'doorbuster_interval_minutes'>;

const MINUTE = 60_000;
/** Failing at the last step of the backoff: checked weekly, for days already. */
const LAST_STEP = config.dormantBackoffDays.length;
/** Passing trouble: asked of nobody until it has lasted to LAST_STEP. */
const PASSING: ReadonlySet<StoreProblem['kind']> = new Set(['timeout', 'network', 'internal']);

const epoch = (sqlite: string): number => Date.parse(`${sqlite.replace(' ', 'T')}Z`);

/** Paused or bought: nothing is checked, so nothing is failing. */
const stopped = (item: Pick<Tracker, 'status'>): boolean => item.status === 'paused' || item.status === 'purchased';

/**
 * When a store on the normal schedule is due (as getDueTrackerUrls): its
 * interval plus jitter after the last check, or the doorbuster interval
 * while that window is open.
 */
function nextRegularCheck(store: StoreRow, item: ItemRow, now: number): number {
  if (!store.last_checked_at) return now;
  const last = epoch(store.last_checked_at);
  const regular = last + (item.check_interval_minutes + item.jitter_minutes) * MINUTE;
  if (!item.doorbuster_start_at || !item.doorbuster_end_at || !item.doorbuster_interval_minutes) return regular;
  const start = Date.parse(item.doorbuster_start_at);
  const end = Date.parse(item.doorbuster_end_at);
  const during = Math.max(start, last + item.doorbuster_interval_minutes * MINUTE, now);
  const isRegularInside = Math.max(regular, now) >= start && Math.max(regular, now) <= end;
  if (during <= end) return isRegularInside ? during : Math.min(during, regular);
  return isRegularInside ? end : regular;
}

/** What is wrong with a store, or null when nothing is (or nothing is being checked). */
export function storeProblem(store: StoreRow, item: ItemRow, now: number = Date.now()): StoreProblem | null {
  if (stopped(item)) return null;
  // A message without a failure is a note (a check put off), not a problem.
  const failing = store.status !== 'active' || (store.last_error !== null && store.consecutive_failures > 0);
  if (!failing) return null;

  const why = failureKindOf(store);
  const kind = why === 'left_shop' ? 'no_price' : why;
  const dormant = store.status === 'dormant';
  // 'blocked' and the old 'paused' are never checked by the scheduler.
  const retries = store.status !== 'blocked' && store.status !== 'paused';
  const needs_you = !retries || (dormant && (!PASSING.has(kind) || store.dormant_step >= LAST_STEP));

  let at: number | null = null;
  if (retries && store.fetch_via === 'server') {
    at = dormant ? (store.next_retry_at ? epoch(store.next_retry_at) : now) : nextRegularCheck(store, item, now);
    at = Math.max(at, now);
    // Shopify stores wait until the pool may ask again.
    if (usesShopifyPool(store.url, now)) at = Math.max(at, shopifyBackoffUntil(now) ?? 0);
  }
  return {
    kind, ...(why === 'left_shop' ? { left_shop: true as const } : {}), needs_you, retries,
    next_check_at: at === null || Number.isNaN(at) ? null : new Date(at).toISOString(),
  };
}

/** What is wrong with an item, from its stores in their order. */
export function itemProblem(
  item: ItemRow & Pick<Tracker, 'count_all_conditions'>,
  stores: Array<StoreRow & Pick<TrackerUrl, 'condition'>>,
  now: number = Date.now(),
): ItemProblem {
  const all = stores.map(store => ({ store, problem: storeProblem(store, item, now) }));
  const counted = all.filter(s => storeCounts(item, s.store));
  // An item with no store that counts goes by all of them, as its state does.
  const problems = (counted.length > 0 ? counted : all).map(s => s.problem);
  const broken = problems.length > 0 && problems.every(p => p !== null) ? problems as StoreProblem[] : null;
  const times = (broken ?? []).map(p => p.next_check_at).filter((t): t is string => t !== null).sort();
  return {
    problem: broken && {
      ...(broken.find(p => p.needs_you) ?? broken[0]),
      retries: broken.some(p => p.retries),
      next_check_at: times[0] ?? null,
    },
    stores_needing_you: all.filter(s => s.problem?.needs_you).length,
  };
}

/** Tracker rows with what is wrong with them (ItemProblem). */
export function withProblems<T extends ItemRow & Pick<Tracker, 'id' | 'count_all_conditions'>>(rows: T[], now: number = Date.now()): Array<T & ItemProblem> {
  // Only items with a store that isn't simply fine need a closer look.
  const stores = getDb().prepare(`
    SELECT s.* FROM tracker_urls s WHERE s.tracker_id IN (
      SELECT f.tracker_id FROM tracker_urls f
      WHERE f.tracker_id IN (SELECT value FROM json_each(?)) AND (f.status <> 'active' OR f.consecutive_failures > 0))
    ORDER BY s.tracker_id, s.position
  `).all(JSON.stringify(rows.map(r => r.id))) as TrackerUrl[];
  const byItem = new Map<number, TrackerUrl[]>();
  for (const s of stores) {
    const list = byItem.get(s.tracker_id);
    if (list) list.push(s); else byItem.set(s.tracker_id, [s]);
  }
  return rows.map(r => ({ ...r, ...itemProblem(r, byItem.get(r.id) ?? [], now) }));
}
