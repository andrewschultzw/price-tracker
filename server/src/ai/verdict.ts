/**
 * Is this a good price? Judged against the item's own usual price: the
 * middle (median) of its lowest price on each of the last 90 days. No AI and
 * no stored answer: pages work it out from the price history when they are
 * asked (db/advice.ts), so it always fits the price it is shown beside.
 *
 * Tiers keep their old names, which webhooks and the browser extension read:
 *   BUY  = "Good price"  (5% or more below usual)
 *   HOLD = "Usual price", or not enough history yet (reasonKey tells them apart)
 *   WAIT = "High price"  (5% or more above usual)
 */
import { formatMoney } from '../lib/currency.js';
import { middlePrice, type DailyMin } from '../stats/price-stats.js';
import type { Verdict } from './types.js';

const DAY_MS = 86_400_000;
const ADVICE_WINDOW_DAYS = 90;
/** Advice starts once the prices reach back this far... */
const MIN_SPAN_DAYS = 14;
/** ...and were read on at least this many different days. */
const MIN_PRICED_DAYS = 5;
/** How far from usual counts as good or high, in percent. */
const CLEAR_PCT = 5;
/** Days with a price from which "in 90 days" is fair to say. */
const FULL_WINDOW_DAYS = 85;

const cents = (price: number) => Math.round(price * 100);
const clearlyBelow = (price: number, than: number) => cents(price) * 100 <= cents(than) * (100 - CLEAR_PCT);
const clearlyAbove = (price: number, than: number) => cents(price) * 100 >= cents(than) * (100 + CLEAR_PCT);

/** The first UTC date (YYYY-MM-DD) of the 90 that end today. */
export function adviceWindowStart(nowMs: number): string {
  return new Date(nowMs - (ADVICE_WINDOW_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
}

/** The window's days with a usable price. Days without a reading aren't there. */
function windowDays(days: DailyMin[], nowMs: number): DailyMin[] {
  const start = adviceWindowStart(nowMs);
  return days.filter(d => d.price > 0 && d.date >= start);
}

/** The item's usual price, or null while there are too few prices to say. */
export function usualPriceOf(days: DailyMin[], nowMs: number): number | null {
  const recent = windowDays(days, nowMs);
  const firstMs = Math.min(nowMs, ...recent.map(d => Date.parse(`${d.date}T00:00:00Z`)));
  const spanDays = Math.floor((nowMs - firstMs) / DAY_MS);
  if (spanDays < MIN_SPAN_DAYS || recent.length < MIN_PRICED_DAYS) return null;
  return middlePrice(recent.map(d => d.price));
}

/**
 * `days` holds one lowest price per day and `price` is the one being judged;
 * both must come from the same sellers and be in `currency`. The reason is
 * shown to wishlist guests too, so it never mentions the owner's target.
 */
export function judgePrice(price: number, days: DailyMin[], nowMs: number, currency: string): Verdict {
  const recent = windowDays(days, nowMs);
  const count = recent.length;
  const usualPrice = usualPriceOf(days, nowMs);
  if (usualPrice === null) {
    return {
      tier: 'HOLD',
      reasonKey: 'gathering_data',
      reason: `Still gathering prices: ${count} ${count === 1 ? 'day' : 'days'} so far.`,
      usualPrice: null,
    };
  }

  const prices = recent.map(d => d.price);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const period = count >= FULL_WINDOW_DAYS ? `${ADVICE_WINDOW_DAYS} days` : `${count} days of prices`;
  const usual = formatMoney(usualPrice, currency);
  const pct = Math.round((Math.abs(cents(price) - cents(usualPrice)) / cents(usualPrice)) * 100);
  // Worth saying only of a price clearly lower than both today's and usual.
  const wasLower = clearlyBelow(low, price) && clearlyBelow(low, usualPrice)
    ? ` It has been as low as ${formatMoney(low, currency)} in ${period}.`
    : '';

  if (clearlyBelow(price, usualPrice)) {
    const compared = cents(price) <= cents(low) ? ` Nothing lower in ${period}.` : wasLower;
    return { tier: 'BUY', reasonKey: 'below_usual', reason: `${pct}% below its usual ${usual}.${compared}`, usualPrice };
  }
  if (clearlyAbove(price, usualPrice)) {
    return { tier: 'WAIT', reasonKey: 'above_usual', reason: `${pct}% above its usual ${usual}.${wasLower}`, usualPrice };
  }
  if (cents(low) === cents(high) && cents(low) === cents(price)) {
    return { tier: 'HOLD', reasonKey: 'at_usual', reason: `It hasn't changed in ${period}.`, usualPrice };
  }
  const near = cents(price) === cents(usualPrice) ? 'At' : 'About';
  return { tier: 'HOLD', reasonKey: 'at_usual', reason: `${near} its usual ${usual}.${wasLower}`, usualPrice };
}

/** How many of the window's days cost more, about the same (within 1%) or less. */
export interface DaysCompared {
  days: number;
  higher: number;
  same: number;
  lower: number;
}

export function compareDays(price: number, days: DailyMin[], nowMs: number): DaysCompared {
  const recent = windowDays(days, nowMs);
  const out: DaysCompared = { days: recent.length, higher: 0, same: 0, lower: 0 };
  for (const d of recent) {
    if (Math.abs(cents(d.price) - cents(price)) * 100 <= cents(price)) out.same += 1;
    else if (d.price > price) out.higher += 1;
    else out.lower += 1;
  }
  return out;
}
