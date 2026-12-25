/**
 * Weekly digest — data gathering (phase 3). One function per section, all
 * scoped to a single user, composed by gatherDigestData(). SQL lives here
 * rather than db/queries.ts because these aggregations serve only the
 * digest (same modularity precedent as db/purchase-intents.ts).
 */

import { getDb } from '../db/connection.js';
import { usualPriceOf } from '../ai/verdict.js';
import { getDailyLows } from '../db/advice.js';
import { alertCountsSql, readingCountsSql, storeCountsSql } from '../db/counting.js';
import { withProblems, type ItemProblem } from '../db/problems.js';
import { storeCurrency, type Tracker, type TrackerUrlCondition } from '../db/queries.js';
import { problemMessage } from '../scraper/failure-kind.js';
import { computePriceStats, thresholdStaleness } from '../stats/price-stats.js';
import type {
  DigestAttention,
  DigestBelowUsual,
  DigestData,
  DigestDrop,
  DigestRecordLow,
  DigestRestock,
  DigestStaleThreshold,
  DigestUnclaimedWin,
} from './build.js';

const DAY_MS = 86_400_000;

type TrackerRow = Tracker & ItemProblem & { stores: number };

/** The label of the store an alert's price was from: the lowest such alert in the last `days`. */
function alertCondition(trackerId: number, types: string, price: number, days: number): TrackerUrlCondition | null {
  const row = getDb().prepare(`
    SELECT COALESCE(n.condition, s.condition) AS condition
    FROM notifications n LEFT JOIN tracker_urls s ON s.id = n.tracker_url_id
    WHERE n.tracker_id = ? AND n.alert_type LIKE ? AND n.price = ? AND n.sent_at >= datetime('now', ?)
    ORDER BY n.id DESC LIMIT 1
  `).get(trackerId, types, price, `-${days} days`) as { condition: TrackerUrlCondition | null } | undefined;
  return row?.condition ?? null;
}

function userTrackers(userId: number): TrackerRow[] {
  return withProblems(getDb().prepare(`
    SELECT t.*, (SELECT COUNT(*) FROM tracker_urls s WHERE s.tracker_id = t.id) AS stores FROM trackers t WHERE t.user_id = ?
  `).all(userId) as Array<Tracker & { stores: number }>);
}

/** Top-5 percentage drops over the trailing week, daily-min basis. */
function weeklyDrops(trackers: TrackerRow[], nowMs: number): DigestDrop[] {
  const drops: DigestDrop[] = [];
  for (const t of trackers) {
    if (t.status !== 'active') continue;
    const week = getDailyLows([t.id]).get(t.id)!.filter(
      d => nowMs - Date.parse(`${d.date}T00:00:00Z`) <= 8 * DAY_MS,
    );
    if (week.length < 2) continue;
    const from = week[0].price;
    const to = week[week.length - 1].price;
    if (from <= 0 || to >= from) continue;
    drops.push({ tracker_id: t.id, name: t.name, from, to, pct: ((from - to) / from) * 100 });
  }
  // The label of the store that lowest price was read at.
  const readAt = getDb().prepare(`
    SELECT COALESCE(s.condition, p.condition) FROM price_history p LEFT JOIN tracker_urls s ON s.id = p.tracker_url_id
    WHERE p.tracker_id = ? AND p.price = ? AND ${readingCountsSql('p')} ORDER BY p.id DESC LIMIT 1
  `).pluck();
  return drops.sort((a, b) => b.pct - a.pct).slice(0, 5)
    .map(d => ({ ...d, condition: readAt.get(d.tracker_id, d.to) as TrackerUrlCondition | null }));
}

/** Record-low alerts fired in the last 7 days, best tier per tracker. */
function weeklyRecordLows(userId: number): DigestRecordLow[] {
  const rows = getDb().prepare(`
    SELECT n.tracker_id, t.name, n.alert_type AS tier, MIN(n.price) AS price,
           MAX(CASE n.alert_type
             WHEN 'low_all_time' THEN 3 WHEN 'low_90d' THEN 2 ELSE 1 END) AS sev
    FROM notifications n
    INNER JOIN trackers t ON t.id = n.tracker_id
    WHERE t.user_id = ?
      AND n.alert_type LIKE 'low_%' AND ${alertCountsSql('n', 't')}
      AND n.sent_at >= datetime('now', '-7 days')
    GROUP BY n.tracker_id
    ORDER BY sev DESC, price ASC
  `).all(userId) as Array<{ tracker_id: number; name: string; tier: string; price: number; sev: number }>;
  const SEV_TIER: Record<number, string> = { 3: 'low_all_time', 2: 'low_90d', 1: 'low_30d' };
  return rows.map(r => ({
    tracker_id: r.tracker_id,
    name: r.name,
    tier: SEV_TIER[r.sev] ?? r.tier,
    price: r.price,
    condition: alertCondition(r.tracker_id, 'low_%', r.price, 7),
  }));
}

/**
 * Alerts of the last 7 days for "X% below its usual price", the lowest one of
 * each item. By newer_rules, not alert_type: one that also met the target is
 * stored as that.
 */
function weeklyBelowUsual(userId: number): DigestBelowUsual[] {
  return getDb().prepare(`
    SELECT n.tracker_id, t.name, MIN(n.price) AS price, json_extract(n.newer_rules, '$.usual') AS usual,
           COALESCE(n.condition, s.condition) AS condition
    FROM notifications n
    INNER JOIN trackers t ON t.id = n.tracker_id
    LEFT JOIN tracker_urls s ON s.id = n.tracker_url_id
    WHERE t.user_id = ?
      AND json_extract(n.newer_rules, '$.usual') > 0 AND ${alertCountsSql('n', 't')}
      AND n.sent_at >= datetime('now', '-7 days')
    GROUP BY n.tracker_id
    ORDER BY MIN(n.price) / json_extract(n.newer_rules, '$.usual')
  `).all(userId) as DigestBelowUsual[];
}

/** Back-in-stock alerts fired in the last 7 days (phase 4). */
function weeklyRestocks(userId: number): DigestRestock[] {
  const rows = getDb().prepare(`
    SELECT n.tracker_id, t.name, MIN(n.price) AS price
    FROM notifications n
    INNER JOIN trackers t ON t.id = n.tracker_id
    WHERE t.user_id = ?
      AND n.alert_type = 'back_in_stock' AND ${alertCountsSql('n', 't')}
      AND n.sent_at >= datetime('now', '-7 days')
    GROUP BY n.tracker_id
    ORDER BY MAX(n.sent_at) DESC
  `).all(userId) as DigestRestock[];
  return rows.map(r => ({ ...r, condition: alertCondition(r.tracker_id, 'back_in_stock', r.price, 7) }));
}

/** Items that can't be checked. Never a paused one: its owner stopped it. */
function attentionList(trackers: TrackerRow[], nowMs: number): DigestAttention[] {
  const out: DigestAttention[] = [];
  for (const t of trackers) {
    if (t.status !== 'error' && t.status !== 'blocked') continue;
    const checked = t.last_checked_at ? Date.parse(t.last_checked_at.replace(' ', 'T') + 'Z') : NaN;
    out.push({
      tracker_id: t.id,
      name: t.name,
      // Each of several stores can fail for its own reason: the page says which.
      detail: t.stores > 1
        ? "The stores this item's price comes from can't be read right now. Open the item to see why."
        : problemMessage(t.problem?.left_shop ? 'left_shop' : t.problem?.kind ?? 'unknown'),
      daysSince: Number.isFinite(checked) ? Math.floor((nowMs - checked) / DAY_MS) : null,
    });
  }
  return out;
}

/** Thresholds the phase-1 detector flags as unreachable or trivially loose. */
function staleThresholds(trackers: TrackerRow[], nowMs: number): DigestStaleThreshold[] {
  const out: DigestStaleThreshold[] = [];
  const hasUncounted = getDb().prepare(`
    SELECT 1 FROM tracker_urls s JOIN trackers t ON t.id = s.tracker_id WHERE t.id = ? AND NOT ${storeCountsSql('s', 't')} LIMIT 1
  `);
  for (const t of trackers) {
    if (t.status !== 'active' || !t.threshold_price) continue;
    // The sellers that count, as on the item's page: a target fires on those.
    const days = getDailyLows([t.id]).get(t.id)!;
    const kind = thresholdStaleness(t.threshold_price, computePriceStats(days, nowMs), usualPriceOf(days, nowMs));
    if (kind) {
      out.push({
        tracker_id: t.id, name: t.name, threshold: t.threshold_price, kind,
        ...(hasUncounted.get(t.id) ? { newOnly: true } : {}),
      });
    }
    if (out.length >= 10) break;
  }
  return out;
}

/** Threshold alerts fired in the last 30d on still-active trackers with no purchase. */
function unclaimedWins(userId: number, nowMs: number): DigestUnclaimedWin[] {
  const rows = getDb().prepare(`
    SELECT t.id AS tracker_id, t.name, t.threshold_price AS threshold,
           MIN(n.price) AS bestPrice, MAX(n.sent_at) AS lastAt
    FROM notifications n
    INNER JOIN trackers t ON t.id = n.tracker_id
    WHERE t.user_id = ?
      AND t.status = 'active'
      AND t.threshold_price IS NOT NULL
      AND n.alert_type = 'threshold' AND ${alertCountsSql('n', 't')}
      AND n.sent_at >= datetime('now', '-30 days')
      AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.tracker_id = t.id)
    GROUP BY t.id
    ORDER BY (t.threshold_price - MIN(n.price)) DESC
    LIMIT 10
  `).all(userId) as Array<{ tracker_id: number; name: string; threshold: number; bestPrice: number; lastAt: string }>;
  return rows.map(r => ({
    tracker_id: r.tracker_id,
    name: r.name,
    threshold: r.threshold,
    bestPrice: r.bestPrice,
    condition: alertCondition(r.tracker_id, 'threshold', r.bestPrice, 30),
    daysAgo: Math.max(0, Math.floor((nowMs - Date.parse(r.lastAt.replace(' ', 'T') + 'Z')) / DAY_MS)),
  }));
}

function footerStats(userId: number, trackers: TrackerRow[]): DigestData['footer'] {
  const active = trackers.filter(t => t.status === 'active').length;
  const paused = trackers.filter(t => t.status === 'paused').length;
  const problem = trackers.filter(t => t.status === 'error' || t.status === 'blocked').length;
  const checks = getDb().prepare(`
    SELECT COUNT(*) AS c FROM price_history ph
    INNER JOIN trackers t ON t.id = ph.tracker_id
    WHERE t.user_id = ? AND ph.scraped_at >= datetime('now', '-7 days')
  `).get(userId) as { c: number };
  return { active, paused, problem, checksThisWeek: checks.c };
}

export function gatherDigestData(userId: number, nowMs: number): DigestData {
  const trackers = userTrackers(userId);
  return {
    drops: weeklyDrops(trackers, nowMs),
    recordLows: weeklyRecordLows(userId),
    belowUsual: weeklyBelowUsual(userId),
    restocks: weeklyRestocks(userId),
    attention: attentionList(trackers, nowMs),
    staleThresholds: staleThresholds(trackers, nowMs),
    unclaimedWins: unclaimedWins(userId, nowMs),
    footer: footerStats(userId, trackers),
    currencies: Object.fromEntries(trackers.map(t => [t.id, storeCurrency(t.normalized_url, t.url)])),
  };
}
