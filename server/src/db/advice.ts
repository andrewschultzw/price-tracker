/**
 * Buying advice for trackers as pages show them, worked out when asked.
 *
 * The ai_verdict_* columns hold answers an older build stored. Nothing reads
 * or writes them any more: a stored answer goes stale the moment the price
 * or the item's state changes. Every response that carries a tracker goes
 * through withAdvice, which puts today's advice in those fields instead.
 */
import { adviceWindowStart, judgePrice } from '../ai/verdict.js';
import type { Signals, Verdict } from '../ai/types.js';
import type { DailyMin } from '../stats/price-stats.js';
import { currencyFor } from '../lib/currency.js';
import { logger } from '../logger.js';
import { getDb } from './connection.js';
import { readingCountsSql, storeCountsSql } from './counting.js';

const DAY_MS = 86_400_000;
/** A price last read longer ago than this isn't today's price: no advice. */
const STALE_PRICE_DAYS = 7;

/**
 * The readings that say what an item costs: its present sellers that count
 * (db/counting.ts), in its own currency. That is what trackers.last_price is
 * the lowest of (refreshTrackerAggregates), so the price and what it is
 * compared with always match. Rows of a removed seller (no seller id) don't
 * count, unless the tracker has no seller rows at all. Nor do held readings:
 * the app itself doubts those (scheduler/page-wide-hold.ts).
 * `p` is price_history; `tc` has the tracker's `id` and its currency, `cur`.
 */
export const COUNTED_READING = `p.price > 0 AND p.currency = tc.cur
  AND COALESCE(p.source, '') NOT LIKE '%-held' AND ${readingCountsSql('p')}
  AND (p.tracker_url_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM tracker_urls s WHERE s.tracker_id = tc.id))`;

/** Lowest counted price per UTC day for each tracker, oldest day first. */
export function getDailyLows(trackerIds: number[], sinceDate: string = ''): Map<number, DailyMin[]> {
  const rows = getDb().prepare(`
    WITH tc AS MATERIALIZED (
      SELECT id, store_currency(COALESCE(NULLIF(normalized_url, ''), url)) AS cur
      FROM trackers WHERE id IN (SELECT value FROM json_each(?))
    )
    SELECT p.tracker_id, DATE(p.scraped_at) AS date, MIN(p.price) AS price
    FROM tc JOIN price_history p ON p.tracker_id = tc.id
    WHERE p.scraped_at >= ? AND ${COUNTED_READING}
    GROUP BY p.tracker_id, DATE(p.scraped_at)
    ORDER BY p.tracker_id, DATE(p.scraped_at)
  `).all(JSON.stringify(trackerIds), sinceDate) as Array<DailyMin & { tracker_id: number }>;
  const out = new Map<number, DailyMin[]>(trackerIds.map(id => [id, []]));
  for (const { tracker_id, date, price } of rows) out.get(tracker_id)!.push({ date, price });
  return out;
}

interface StateRow {
  id: number;
  url: string;
  normalized_url: string | null;
  last_price: number | null;
  last_error: string | null;
  consecutive_failures: number;
  status: string;
  check_interval_minutes: number;
}

interface SellerRow {
  id: number;
  tracker_id: number;
  url: string;
  page_key: string | null;
  last_price: number | null;
  status: string;
  consecutive_failures: number;
  availability: string;
  last_source: string | null;
  pending_confirmation_at: string | null;
}

/** Whether the item is one to give advice on: watched, with a price. */
function isWatched(t: StateRow): boolean {
  return t.status === 'active' && t.last_price !== null && t.last_price > 0;
}

/**
 * The sellers that vouch for the shown price: they ask it, have it in stock,
 * answered their last check, and aren't showing a price the app itself
 * doubts (held, or waiting for a second look).
 */
function sellersAtPrice(t: StateRow, sellers: SellerRow[]): SellerRow[] {
  const currency = currencyFor(t.normalized_url || t.url);
  return sellers.filter(s =>
    s.last_price === t.last_price
    && currencyFor(s.page_key || s.url) === currency
    && s.status === 'active'
    && s.consecutive_failures === 0
    && s.availability !== 'out_of_stock'
    && s.pending_confirmation_at === null
    && !(s.last_source ?? '').endsWith('-held'));
}

/** Today's advice per tracker; null where there is none to give. */
export function getAdvice(trackerIds: number[], nowMs: number = Date.now()): Map<number, Verdict | null> {
  const out = new Map<number, Verdict | null>(trackerIds.map(id => [id, null]));
  if (trackerIds.length === 0) return out;
  const ids = JSON.stringify(trackerIds);
  const db = getDb();
  const trackers = db.prepare(`
    SELECT id, url, normalized_url, last_price, last_error, consecutive_failures, status, check_interval_minutes
    FROM trackers WHERE id IN (SELECT value FROM json_each(?))
  `).all(ids) as StateRow[];
  const sellerRows = db.prepare(`
    SELECT s.id, s.tracker_id, s.url, s.page_key, s.last_price, s.status, s.consecutive_failures, s.availability,
           s.last_source, s.pending_confirmation_at
    FROM tracker_urls s JOIN trackers t ON t.id = s.tracker_id
    WHERE s.tracker_id IN (SELECT value FROM json_each(?)) AND ${storeCountsSql('s', 't')}
  `).all(ids) as SellerRow[];
  const sellers = new Map<number, SellerRow[]>(trackerIds.map(id => [id, []]));
  for (const s of sellerRows) sellers.get(s.tracker_id)!.push(s);

  const watched = trackers.filter(isWatched);
  const watchedIds = watched.map(t => t.id);
  const windowStart = adviceWindowStart(nowMs);
  const lows = getDailyLows(watchedIds, windowStart);
  const lastRead = new Map((db.prepare(`
    SELECT tracker_url_id AS id, DATE(MAX(scraped_at)) AS date FROM price_history
    WHERE tracker_id IN (SELECT value FROM json_each(?)) AND scraped_at >= ? AND tracker_url_id IS NOT NULL
    GROUP BY tracker_url_id
  `).all(JSON.stringify(watchedIds), windowStart) as Array<{ id: number; date: string }>).map(r => [r.id, r.date]));
  for (const t of watched) {
    const days = lows.get(t.id)!;
    const own = sellers.get(t.id)!;
    // When the shown price was last read. A seller that hasn't been checked
    // lately keeps its old price, however fresh another seller's is.
    let newest: string | undefined;
    if (own.length > 0) {
      newest = sellersAtPrice(t, own).map(s => lastRead.get(s.id) ?? '').sort().pop();
    } else if (!(t.last_error !== null && t.consecutive_failures > 0)) {
      newest = days[days.length - 1]?.date;
    }
    if (!newest) continue;
    const ageDays = Math.floor((nowMs - Date.parse(`${newest}T00:00:00Z`)) / DAY_MS);
    // An item checked less than weekly gets three of its own intervals.
    if (ageDays > Math.max(STALE_PRICE_DAYS, (3 * t.check_interval_minutes) / 1440)) continue;
    out.set(t.id, judgePrice(t.last_price!, days, nowMs, currencyFor(t.normalized_url || t.url)));
  }
  return out;
}

/**
 * Whether a summary written from these signals still fits: it was told the
 * usual price (older ones weren't, and called ordinary prices low), that has
 * not moved by more than 2% since, and today's price is the one it speaks of.
 * The weekly rewrite brings it back.
 */
function summaryFits(
  signalsJson: string | null | undefined,
  price: number | null | undefined,
  usualPrice: number | null,
): boolean {
  if (!signalsJson || price == null) return false;
  try {
    const s = JSON.parse(signalsJson) as Partial<Signals> | null;
    if (s?.usual_price === undefined || s.current_price === undefined) return false;
    const sameUsual = s.usual_price === null || usualPrice === null
      ? s.usual_price === usualPrice
      : Math.abs(s.usual_price - usualPrice) <= usualPrice * 0.02;
    return sameUsual && Math.abs(s.current_price - price) < 0.005;
  } catch (err) {
    logger.warn({ err: String(err) }, 'ai_signals_json is not valid JSON; summary left out');
    return false;
  }
}

/**
 * Tracker rows on their way out: the stored verdict replaced by today's
 * advice (or nulls), and the AI summary left out when there is no advice or
 * it no longer fits.
 */
export function withAdvice<T extends { id: number }>(rows: T[]): T[] {
  const advice = getAdvice(rows.map(r => r.id));
  return rows.map(row => {
    const a = advice.get(row.id) ?? null;
    const { ai_signals_json, last_price } = row as { ai_signals_json?: string | null; last_price?: number | null };
    const summaryStands = a !== null && 'ai_summary' in row && summaryFits(ai_signals_json, last_price, a.usualPrice);
    return {
      ...row,
      ai_verdict_tier: a?.tier ?? null,
      ai_verdict_reason: a?.reason ?? null,
      ai_verdict_reason_key: a?.reasonKey ?? null,
      ai_verdict_updated_at: null,
      ...('ai_summary' in row && !summaryStands ? { ai_summary: null, ai_summary_updated_at: null } : {}),
    };
  });
}
