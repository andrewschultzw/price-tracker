/**
 * Two ways to be told about an item's price besides a target and a record
 * low: "X% below its usual price" (trackers.below_usual_pct) and "any drop"
 * (trackers.any_drop). What they go by between two checks is one small state
 * per item (trackers.rule_state); this file says how a reading changes it and
 * what is news. No database and no clock: db/alert-rules.ts brings the facts,
 * scheduler/cron.ts sends.
 *
 * - They go by the item's price, not by each store's. A dearer store that
 *   gets cheaper, or another store at the same price, is no news.
 * - Up slowly: one high reading can be a misread. `floor` is the lowest, over
 *   the item's stores, of each one's last two readings, so the item is only
 *   taken to cost more once that was read twice.
 * - A sold-out store sets no price. When it is back, that is news of its own
 *   (its restock alert), and its price is only where the rules go on from.
 * - Down only when its owner was told, or changed what the price is made of.
 *   So small drops add up, and a drop that can't be sent now (a cooldown, a
 *   send that failed) is still news at the next check.
 */
import { formatMoney, smallestDrop } from '../lib/currency.js';

export const BELOW_USUAL_CHOICES = [5, 10, 15, 20, 30] as const;

/** A drop counts from this many percent, and from smallestDrop() (lib/currency.ts). */
export const SMALLEST_DROP_PCT = 1;

/** A price its owner was told about in this many days isn't news again when it comes back. */
export const TOLD_DAYS = 30;

export type NewRule = 'below_usual' | 'any_drop';

export interface AlertRules {
  /** Null: off. */
  belowUsualPct: number | null;
  anyDrop: boolean;
}

/**
 * Where the price is, for "X% below usual":
 * - ready: above the line; crossing it is news.
 * - crossed: it dropped below the line, and that wasn't sent yet.
 * - told: its owner knows it is below the line.
 * - passed: the line moved past the price by itself (the usual price moves
 *   with time). Not news; the next real drop is.
 */
export type BelowState = 'ready' | 'crossed' | 'told' | 'passed';

export interface RuleState {
  /** The price the owner last knew: any drop is counted from here. Null: none read yet. */
  known: number | null;
  below: BelowState;
  /**
   * The last price that wasn't a crossing, kept until one is sent: where the
   * line passed the price ('passed'), or what it went back up to before the
   * crossing was sent ('crossed'). Back near it (after a misread, say),
   * nothing has dropped.
   */
  passedAt: number | null;
}

/** One reading of an item, as the rules see it. */
export interface RuleReading {
  price: number;
  /** What the item costs now: this price, unless another store that counts is cheaper. */
  itemPrice: number | null;
  /** Not the price changed but what is read: a new store or link, another label, the first check after a pause or a restock. */
  startsOver: boolean;
  /** `floor` (see above) without this reading, and with it. */
  floorBefore: number | null;
  floor: number | null;
  /** The usual price the item's page shows; null while there are too few prices. */
  usual: number | null;
}

const cents = (price: number): number => Math.round(price * 100);

/** Whether a price is at least `pct` percent below the usual one. */
export function belowLine(price: number, usual: number | null, pct: number | null): boolean {
  return usual !== null && pct !== null && cents(price) * 100 <= cents(usual) * (100 - pct);
}

/** The highest price, in whole cents, that is `pct` percent below usual. */
export function lineBelow(usual: number, pct: number): number {
  return Math.floor((cents(usual) * (100 - pct)) / 100) / 100;
}

/** Whether going from one price to another is a drop, not cents or rounding. */
export function isDrop(from: number, to: number, currency: string): boolean {
  const drop = cents(from) - cents(to);
  return drop >= cents(smallestDrop(currency)) && drop * 100 >= cents(from) * SMALLEST_DROP_PCT;
}

/** Whether two prices are too close for one to be a drop from the other. */
export function samePrice(a: number, b: number, currency: string): boolean {
  return !isDrop(Math.max(a, b), Math.min(a, b), currency);
}

/** The state that sends nothing for the price as it is now. */
export function startingState(floor: number | null, usual: number | null, pct: number | null): RuleState {
  return { known: floor, below: floor !== null && belowLine(floor, usual, pct) ? 'told' : 'ready', passedAt: null };
}

/** The part that goes up: what the item's prices are now, whichever store was read or left out. */
export function afterRise(state: RuleState, r: Pick<RuleReading, 'itemPrice' | 'floor' | 'usual'>, pct: number | null): RuleState {
  let { known, below, passedAt } = state;
  if (known !== null && r.floor !== null) known = Math.max(known, r.floor);
  if (r.floor !== null && r.usual !== null && !belowLine(r.floor, r.usual, pct)) {
    below = 'ready';
    passedAt = null;
  }
  // Not sent yet, and the item is above the line again. The lowest such price: one can be a wrong high reading.
  if (below === 'crossed' && r.usual !== null && r.itemPrice !== null && !belowLine(r.itemPrice, r.usual, pct)) {
    passedAt = Math.min(passedAt ?? r.itemPrice, r.itemPrice);
  }
  return { known, below, passedAt };
}

/**
 * The state when a store that was left out for a while is back at `price`.
 * `then`: the state when it was left out. What was news then still is, what
 * wasn't still isn't: the other stores' prices may have moved the state up
 * meanwhile. A higher price than was known then is where a drop counts from.
 */
export function afterComingBack(state: RuleState, then: RuleState, price: number, isBelowLine: boolean): RuleState {
  const known = Math.min(state.known ?? Infinity, Math.max(then.known ?? price, price));
  return isBelowLine && state.below !== 'told' && then.below !== 'ready' ? { ...then, known } : { ...state, known };
}

/** The state after a reading. What is sent for it is newReasons' matter. */
export function afterReading(state: RuleState, r: RuleReading, pct: number | null, currency: string): RuleState {
  let { known, below, passedAt } = afterRise(state, r, pct);
  if (r.itemPrice !== r.price) return { known, below, passedAt };

  const under = belowLine(r.price, r.usual, pct);
  if (r.startsOver || known === null) {
    known = Math.min(known ?? r.price, r.price);
    return under ? { known, below: 'told', passedAt: null } : { known, below, passedAt };
  }
  if (under) {
    if (below === 'ready') {
      return r.floorBefore !== null && r.price < r.floorBefore
        ? { known, below: 'crossed', passedAt: null }
        : { known, below: 'passed', passedAt: r.price };
    }
    // Below since that price: by a drop, or because the line moved?
    if (below !== 'told' && passedAt !== null) {
      const dropped = !belowLine(passedAt, r.usual, pct) || isDrop(passedAt, r.price, currency);
      return { known, below: dropped ? 'crossed' : 'passed', passedAt };
    }
  }
  return { known, below, passedAt };
}

/** "15% below its usual $45.00". */
export function belowUsualText(price: number, usual: number, currency: string): string {
  const pct = Math.round(((cents(usual) - cents(price)) / cents(usual)) * 100);
  return `${pct}% below its usual ${formatMoney(usual, currency)}`;
}

/** A new rule that a price meets, and why, in one sentence with both prices (no full stop). */
export interface NewReason {
  rule: NewRule;
  text: string;
  /** The usual price, or the one it dropped from. */
  comparedWith: number;
}

/**
 * What is news about the item's price, strongest first. `toldBefore`: its
 * owner was told about this price lately. Then nothing is: the returned state
 * knows the price, so it isn't news later either.
 */
export function newReasons(
  state: RuleState,
  price: number,
  rules: AlertRules,
  usual: number | null,
  currency: string,
  toldBefore: () => boolean,
): { reasons: NewReason[]; state: RuleState } {
  const reasons: NewReason[] = [];
  const under = belowLine(price, usual, rules.belowUsualPct);
  if (state.below === 'crossed' && usual !== null && under) {
    reasons.push({ rule: 'below_usual', text: belowUsualText(price, usual, currency), comparedWith: usual });
  }
  if (rules.anyDrop && state.known !== null && isDrop(state.known, price, currency)) {
    reasons.push({
      rule: 'any_drop',
      text: `Dropped from ${formatMoney(state.known, currency)} to ${formatMoney(price, currency)}`,
      comparedWith: state.known,
    });
  }
  if (reasons.length > 0 && toldBefore()) {
    const known = Math.min(state.known ?? price, price);
    return { reasons: [], state: under ? { known, below: 'told', passedAt: null } : { ...state, known } };
  }
  return { reasons, state };
}

/** The state once a message about this price has gone out, for these reasons among others. */
export function afterTelling(state: RuleState, price: number, reasons: NewReason[]): RuleState {
  const { below, passedAt } = state;
  const known = Math.min(state.known ?? price, price);
  return reasons.some(r => r.rule === 'below_usual') ? { known, below: 'told', passedAt: null } : { known, below, passedAt };
}
