/**
 * The facts and the stored state behind the two newer alert rules
 * (alerts/rules.ts says what they mean; scheduler/cron.ts asks at each check).
 *
 * trackers.rule_state is this build's own note, as JSON: the state itself,
 * the currency its prices are in, the newest reading it has seen, and when
 * the item last came out of a pause. If the item has a newer reading than
 * that, a build without these rules checked it in between, and the next check
 * only sets where the rules start from. While both rules are off it is NULL,
 * or only the time of the last pause's end.
 */
import {
  afterComingBack, afterReading, afterRise, afterTelling, belowLine, lineBelow, newReasons, samePrice, startingState,
  SMALLEST_DROP_PCT, TOLD_DAYS, type AlertRules, type BelowState, type NewReason, type RuleState,
} from '../alerts/rules.js';
import { adviceWindowStart, usualPriceOf } from '../ai/verdict.js';
import { currencyFor, smallestDrop } from '../lib/currency.js';
import { logger } from '../logger.js';
import { getDailyLows } from './advice.js';
import { getDb } from './connection.js';
import { alertCountsSql, storeCountsSql } from './counting.js';

interface Stored extends RuleState {
  currency: string;
  /** price_history.id of the item's newest reading that this has seen. */
  reading: number;
  /** When the item was last resumed: a store's first reading after it isn't news. */
  resumedAt?: string;
  /**
   * By store id: the state when a store that gave the item its price was left
   * out (pricesOf). Kept until it was read twice again: the first price it is
   * back with can be a wrong high one.
   */
  away?: Record<string, RuleState>;
}

interface Item {
  rules: AlertRules;
  currency: string;
  stored: Stored | null;
  resumedAt?: string;
}

function itemOf(trackerId: number): Item | null {
  const row = getDb().prepare(
    'SELECT url, normalized_url, below_usual_pct, any_drop, rule_state FROM trackers WHERE id = ?',
  ).get(trackerId) as {
    url: string; normalized_url: string | null;
    below_usual_pct: number | null; any_drop: number | null; rule_state: string | null;
  } | undefined;
  if (!row) return null;
  let note: Partial<Stored> | null = null;
  if (row.rule_state !== null) {
    try {
      note = JSON.parse(row.rule_state) as Partial<Stored> | null;
    } catch (err) {
      logger.error({ trackerId, err }, 'trackers.rule_state is not valid JSON; the alert rules start over');
    }
  }
  return {
    rules: { belowUsualPct: row.below_usual_pct, anyDrop: row.any_drop === 1 },
    currency: currencyFor(row.normalized_url || row.url),
    stored: note?.reading === undefined ? null : note as Stored,
    resumedAt: note?.resumedAt,
  };
}

const isOn = (rules: AlertRules): boolean => rules.belowUsualPct !== null || rules.anyDrop;

function save(trackerId: number, state: Stored | { resumedAt: string } | null): void {
  getDb().prepare('UPDATE trackers SET rule_state = ? WHERE id = ?').run(state && JSON.stringify(state), trackerId);
}

/** price_history rows `p` that say what a store asked: a price, and not one the app itself doubts. */
const GOOD_READING = "p.price > 0 AND COALESCE(p.source, '') NOT LIKE '%-held'";
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

/**
 * What a store asked at its last `count` good readings, newest first, as far
 * as that is in the item's currency (before reading `beforeId`). Nothing once
 * its last two readings are both ones the app doubts: its page may be gone,
 * and its old price must not silence the other stores.
 */
function pricesOf(storeId: number, count: number, currency: string, beforeId: number = NO_LIMIT): number[] {
  const last = getDb().prepare(`
    SELECT COALESCE(p.source, '') LIKE '%-held' FROM price_history p
    WHERE p.tracker_url_id = ? AND p.id < ? AND p.price > 0 ORDER BY p.id DESC LIMIT 2
  `).pluck().all(storeId, beforeId) as number[];
  if (last.length === 2 && last.every(held => held === 1)) return [];
  const good = getDb().prepare(`
    SELECT p.price, p.currency FROM price_history p
    WHERE p.tracker_url_id = ? AND p.id < ? AND ${GOOD_READING} ORDER BY p.id DESC LIMIT ?
  `).all(storeId, beforeId, count) as { price: number; currency: string }[];
  return good.filter(g => g.currency === currency).map(g => g.price);
}

const lowest = (prices: number[]): number | null => (prices.length > 0 ? Math.min(...prices) : null);

/** A store's last good reading in this currency, also while it is left out. */
function lastGoodReading(storeId: number, currency: string, beforeId: number = NO_LIMIT): { scraped_at: string; price: number } | undefined {
  return getDb().prepare(`
    SELECT p.scraped_at, p.price FROM price_history p
    WHERE p.tracker_url_id = ? AND p.id < ? AND p.currency = ? AND ${GOOD_READING} ORDER BY p.id DESC LIMIT 1
  `).get(storeId, beforeId, currency) as { scraped_at: string; price: number } | undefined;
}

/** The same for every store that counts and isn't sold out, together. */
function pricesOfAll(trackerId: number, count: number, currency: string, beforeId?: number, soldOutToo = false): number[] {
  const stores = getDb().prepare(`
    SELECT s.id FROM tracker_urls s JOIN trackers t ON t.id = s.tracker_id
    WHERE s.tracker_id = ? AND s.last_price IS NOT NULL AND ${storeCountsSql('s', 't')}
      ${soldOutToo ? '' : "AND s.availability <> 'out_of_stock'"}
  `).pluck().all(trackerId) as number[];
  return stores.flatMap(id => pricesOf(id, count, currency, beforeId));
}

/** `floor` in alerts/rules.ts. */
const floorOf = (trackerId: number, currency: string): number | null => lowest(pricesOfAll(trackerId, 2, currency));

/** The item's price for the rules: trackers.last_price, but without sold-out stores and readings the app doubts. */
const priceOf = (trackerId: number, currency: string): number | null => lowest(pricesOfAll(trackerId, 1, currency));

function newestReading(trackerId: number, beforeId: number = NO_LIMIT): number {
  return getDb().prepare('SELECT COALESCE(MAX(id), 0) FROM price_history WHERE tracker_id = ? AND id < ?').pluck().get(trackerId, beforeId) as number;
}

/** The usual price as the item's page shows it. */
function usualOf(trackerId: number, pct: number | null): number | null {
  if (pct === null) return null;
  const now = Date.now();
  return usualPriceOf(getDailyLows([trackerId], adviceWindowStart(now)).get(trackerId)!, now);
}

/** Where the rules start from as things are now. */
function fresh(trackerId: number, item: Item): Stored {
  const pct = item.rules.belowUsualPct;
  return {
    ...startingState(floorOf(trackerId, item.currency), usualOf(trackerId, pct), pct),
    currency: item.currency,
    reading: newestReading(trackerId),
    ...(item.resumedAt ? { resumedAt: item.resumedAt } : {}),
  };
}

/** The item's owner changed what its price is made of, so its price now is where the rules start from. */
export function restartAlertRules(trackerId: number): void {
  const item = itemOf(trackerId);
  if (item && isOn(item.rules)) save(trackerId, fresh(trackerId, item));
}

/** Items that come out of a pause (their own or their owner's): what changed meanwhile isn't news, also under a rule switched on later. */
export function alertRulesResumed(where: { trackerId: number } | { userId: number }): void {
  const [column, id] = 'trackerId' in where ? ['id', where.trackerId] : ['user_id', where.userId];
  getDb().prepare(`
    UPDATE trackers SET rule_state = json_set(CASE WHEN json_valid(rule_state) THEN rule_state ELSE '{}' END, '$.resumedAt', datetime('now'))
    WHERE ${column} = ?
  `).run(id);
}

/** Switch the rules on, off, or to another percentage. One that is switched on says nothing about the price as it is. */
export function setAlertRules(trackerId: number, change: { below_usual_pct?: number | null; any_drop?: boolean }): void {
  const db = getDb();
  db.transaction(() => {
    const item = itemOf(trackerId);
    if (!item) return;
    const rules: AlertRules = {
      belowUsualPct: change.below_usual_pct === undefined ? item.rules.belowUsualPct : change.below_usual_pct,
      anyDrop: change.any_drop ?? item.rules.anyDrop,
    };
    const otherPct = rules.belowUsualPct !== item.rules.belowUsualPct;
    const otherDrop = rules.anyDrop !== item.rules.anyDrop;
    if (!otherPct && !otherDrop) return;
    db.prepare("UPDATE trackers SET below_usual_pct = ?, any_drop = ?, updated_at = datetime('now') WHERE id = ?")
      .run(rules.belowUsualPct, rules.anyDrop ? 1 : 0, trackerId);
    const now = fresh(trackerId, { ...item, rules });
    if (!isOn(rules)) save(trackerId, item.resumedAt ? { resumedAt: item.resumedAt } : null);
    else save(trackerId, {
      ...(item.stored ?? now), // the other rule goes on from where it was
      away: awayAfterChange(item, otherPct, otherDrop),
      ...(otherDrop ? { known: now.known } : {}),
      ...(otherPct ? { below: now.below, passedAt: now.passedAt } : {}),
    });
    logger.info({ trackerId, belowUsualPct: rules.belowUsualPct, anyDrop: rules.anyDrop }, 'alert_rules_set');
  })();
}

/** What is noted for stores that are left out, once a rule has changed: nothing from before that is news under it. */
function awayAfterChange({ stored, currency }: Item, otherPct: boolean, otherDrop: boolean): Stored['away'] {
  return Object.fromEntries(Object.entries(stored?.away ?? {}).map(([id, then]) => {
    if (then.known === null) return [id, then]; // BACK_IN_STOCK
    const known = otherDrop ? Math.min(then.known, lastGoodReading(Number(id), currency)?.price ?? then.known) : then.known;
    return [id, otherPct ? { known, below: 'ready', passedAt: null } : { ...then, known }];
  }));
}

/** A reading that was just recorded, with the item's price worked out from it. */
export interface CheckedPrice {
  trackerId: number;
  trackerUrlId: number;
  /** Its price_history row. */
  readingId: number;
  price: number;
  currency: string;
  /** Its store counts for the item, under the label it was read for. */
  counts: boolean;
  /** The app doubts it (scheduler/page-wide-hold.ts). */
  held: boolean;
  /** Another link, label or offer than the reading before it. */
  startsOver: boolean;
  /** Its store was sold out until now. */
  restocked: boolean;
  /** Its owner has seen this price already, so nothing is sent for it (tracker_urls.quiet_price). */
  quiet: boolean;
}

/** Items a message is on its way for: their other stores' checks wait to hear how it went. */
const sending = new Set<number>();

/**
 * Take a reading in, and say what is news about it under the two rules:
 * nothing on an item with neither. Call once for each recorded reading,
 * before anything is awaited.
 */
export function newsUnderRules(r: CheckedPrice): NewReason[] {
  const item = itemOf(r.trackerId);
  if (!item || !isOn(item.rules)) return [];
  const { rules, stored, currency } = item;
  // Another build checked it since, or its prices are in another currency now.
  if (!stored || stored.currency !== currency || newestReading(r.trackerId, r.readingId) > stored.reading) {
    save(r.trackerId, fresh(r.trackerId, item));
    return [];
  }
  const seen: Stored = { ...stored, reading: r.readingId };
  if (!r.counts || r.held || r.price <= 0 || r.currency !== currency) {
    const next = r.counts && r.held ? withoutStore(seen, r, item) : seen;
    save(r.trackerId, r.restocked ? { ...next, away: { ...next.away, [r.trackerUrlId]: BACK_IN_STOCK } } : next);
    return [];
  }
  const before = lastGoodReading(r.trackerUrlId, currency, r.readingId);
  const pricesBefore = pricesOfAll(r.trackerId, 2, currency, r.readingId);
  const usual = usualOf(r.trackerId, rules.belowUsualPct);
  const itemPrice = priceOf(r.trackerId, currency);
  const { [r.trackerUrlId]: noted, ...away } = seen.away ?? {};
  const isBack = before !== undefined && pricesOf(r.trackerUrlId, 1, currency, r.readingId).length === 0;
  let was: RuleState = seen;
  if (isBack || noted) {
    // Without a note (it wasn't the cheapest then, say), only less than its own last price is a drop.
    const then = noted ?? { known: before!.price, below: 'ready', passedAt: null };
    was = afterComingBack(seen, then, r.price, r.price === itemPrice && belowLine(r.price, usual, rules.belowUsualPct));
    seen.away = isBack ? { ...away, [r.trackerUrlId]: then } : away;
    if (isBack) pricesBefore.push(before.price);
  }
  // The first reading since it was sold out that isn't doubted: the next drop counts from this price,
  // also when it is higher than what was known before. The one place where a single high reading does that.
  if (r.restocked || noted?.known === null) {
    seen.away = away;
    if (r.price === itemPrice) was = { ...was, known: r.price };
  }
  const state = afterReading(was, {
    price: r.price,
    itemPrice,
    startsOver: r.startsOver || r.restocked || before === undefined || (stored.resumedAt !== undefined && before.scraped_at <= stored.resumedAt),
    floorBefore: lowest(pricesBefore),
    floor: floorOf(r.trackerId, currency),
    usual,
  }, rules.belowUsualPct, currency);
  if (itemPrice !== r.price || r.quiet || sending.has(r.trackerId)) {
    save(r.trackerId, { ...seen, ...state });
    return [];
  }
  const news = newReasons(state, r.price, rules, usual, currency, () => toldBefore(r.trackerId, r.price, currency));
  save(r.trackerId, { ...seen, ...news.state });
  return news.reasons;
}

/** Noted for a store that is back in stock with a price that can't be used: its next one is no drop. */
const BACK_IN_STOCK: RuleState = { known: null, below: 'told', passedAt: null };

/** A store has just sold out: from now on the item costs what the others ask. */
export function storeSoldOut(trackerId: number): void {
  const item = itemOf(trackerId);
  if (!item?.stored || !isOn(item.rules) || item.stored.currency !== item.currency) return;
  save(trackerId, { ...item.stored, ...risen(item.stored, trackerId, item.rules, item.currency) });
}

/** What is kept after a doubted reading: a second one in a row leaves its store out (pricesOf). */
function withoutStore(seen: Stored, r: CheckedPrice, { rules, currency }: Item): Stored {
  const [last] = pricesOf(r.trackerUrlId, 1, currency, r.readingId);
  if (last === undefined || pricesOf(r.trackerUrlId, 1, currency).length > 0) return seen;
  const { [r.trackerUrlId]: old, ...away } = seen.away ?? {};
  if (old) away[r.trackerUrlId] = old; // left out again before it was read twice
  if (old?.known !== null && last === lowest(pricesOfAll(r.trackerId, 1, currency, r.readingId))) {
    // It gave the item its price: what has happened since then is about that price.
    const { below, passedAt } = old && seen.below === 'ready' ? old : seen;
    away[r.trackerUrlId] = { known: old ? Math.min(old.known!, seen.known ?? old.known!) : seen.known, below, passedAt };
  }
  return { ...seen, ...risen(seen, r.trackerId, rules, currency), away };
}

/** The state once a store no longer sets the item's price: what the others ask may be more. */
function risen(state: RuleState, trackerId: number, rules: AlertRules, currency: string): RuleState {
  const { known, below, passedAt } = state;
  return afterRise({ known, below, passedAt }, {
    itemPrice: priceOf(trackerId, currency),
    floor: floorOf(trackerId, currency),
    usual: usualOf(trackerId, rules.belowUsualPct),
  }, rules.belowUsualPct);
}

/**
 * Whether the owner was sent this price, or one too close to call a drop, in
 * the last TOLD_DAYS days: for a store the item has now (not a removed one, or
 * a link that was wrong), that counts, in the item's currency.
 */
function toldBefore(trackerId: number, price: number, currency: string): boolean {
  const told = getDb().prepare(`
    SELECT DISTINCT n.price, COALESCE(NULLIF(n.page_key, ''), s.url) AS page FROM notifications n
    JOIN tracker_urls s ON s.id = n.tracker_url_id JOIN trackers t ON t.id = n.tracker_id
    WHERE n.tracker_id = ? AND n.sent_at >= datetime('now', ?) AND COALESCE(n.source, '') NOT LIKE '%-held' AND ${alertCountsSql('n', 't')}
  `).all(trackerId, `-${TOLD_DAYS} days`) as { price: number; page: string }[];
  return told.some(n => currencyFor(n.page) === currency && samePrice(n.price, price, currency));
}

/**
 * Send an alert, and let the rules know its price once a channel has taken
 * it. If none has, nothing changes: the drop is news again at the next check.
 */
export async function tellingRules(
  alert: { trackerId: number; price: number; currency: string; held: boolean; news: NewReason[] },
  send: () => Promise<string[]>,
): Promise<string[]> {
  const claimed = alert.news.length > 0;
  if (claimed) sending.add(alert.trackerId);
  try {
    const sent = await send();
    if (sent.length > 0 && !alert.held) {
      const item = itemOf(alert.trackerId);
      if (item?.stored && item.currency === alert.currency && item.stored.currency === alert.currency) {
        save(alert.trackerId, { ...item.stored, ...afterTelling(item.stored, alert.price, alert.news) });
      }
    }
    return sent;
  } finally {
    if (claimed) sending.delete(alert.trackerId);
  }
}

/** What the item's page needs to put the two rules in words. */
export interface AlertRulesView {
  /** The smallest drop "any drop" sends: this amount in the item's currency, and this percent of the price. */
  smallest_drop: { amount: number; pct: number };
  usual_price: number | null;
  /** The percentage that the next two are for; null: off. */
  below_usual_pct: number | null;
  /** "X% below usual" is met at this price or less; null when it is off or there are too few prices. */
  below_usual_at: number | null;
  /**
   * Null: off. 'waiting': too few prices. 'above': it isn't there. The rest
   * all say it is there now: 'told' (it has to go back above first), 'passed'
   * (the usual price moved; a further drop is sent), 'crossed' (not sent yet).
   */
  below_usual_state: 'waiting' | 'above' | Exclude<BelowState, 'ready'> | null;
  /**
   * The price on the item's page is a sold-out store's. 'some': the two rules
   * go by the others'. 'all': there is no other, so they wait.
   */
  sold_out: 'some' | 'all' | null;
}

export function alertRulesView(trackerId: number, usual: number | null): AlertRulesView | null {
  const item = itemOf(trackerId);
  if (!item) return null;
  const pct = item.rules.belowUsualPct;
  const below = item.stored?.below ?? 'told';
  const price = priceOf(trackerId, item.currency);
  const differs = lowest(pricesOfAll(trackerId, 1, item.currency, undefined, true)) !== price;
  let state: AlertRulesView['below_usual_state'] = null;
  if (pct !== null) {
    if (usual === null) state = 'waiting';
    else if (price === null || !belowLine(price, usual, pct)) state = 'above';
    else state = below === 'ready' ? 'passed' : below;
  }
  return {
    smallest_drop: { amount: smallestDrop(item.currency), pct: SMALLEST_DROP_PCT },
    usual_price: usual,
    below_usual_pct: pct,
    below_usual_at: usual !== null && pct !== null ? lineBelow(usual, pct) : null,
    below_usual_state: state,
    sold_out: !differs ? null : price === null ? 'all' : 'some',
  };
}
