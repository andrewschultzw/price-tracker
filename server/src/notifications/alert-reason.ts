/**
 * Why an alert is sent, as every channel shows it: a label or title for the
 * strongest reason, and one line that may name the others. Strongest first:
 * back in stock, the target, the lowest price ever, X% below usual, the
 * lowest in 90 or 30 days, any drop (alerts/rules.ts has the two newer ones).
 */
import type { NewReason } from '../alerts/rules.js';

/** What a channel shows besides the target. A record low, a restock or one of the newer rules. */
export interface AlertReason {
  tier: string;
  context: string;
}

const NEWER: Record<string, string> = { below_usual: 'Below usual price', any_drop: 'Price drop' };

export const isNewerRule = (tier: string): boolean => tier in NEWER;

/** The label before the reason's line. */
export function reasonLabel(tier: string): string {
  if (tier === 'back_in_stock') return 'Stock';
  return isNewerRule(tier) ? 'Why' : 'Record';
}

/** What an alert without a target is called, as in a sentence: "Record low". */
export function reasonTitle(tier: string): string {
  if (tier === 'back_in_stock') return 'Back in stock';
  return NEWER[tier] ?? 'Record low';
}

/** The same as a title: "Record Low". */
export const reasonHeading = (tier: string): string =>
  reasonTitle(tier).split(' ').map(w => (w === 'in' ? w : w[0].toUpperCase() + w.slice(1))).join(' ');

const lowerFirst = (s: string): string => s[0].toLowerCase() + s.slice(1);

/** One reason and line for all of them: `low` as it is when neither newer rule is met. */
export function combineReasons(low: AlertReason | null, news: NewReason[]): AlertReason | null {
  const newer = news.map(n => ({ tier: n.rule as string, context: n.text }));
  if (newer.length === 0) return low;
  const weakLow = low !== null && (low.tier === 'low_90d' || low.tier === 'low_30d');
  const rank = (r: AlertReason): number => (r.tier === 'below_usual' ? 1 : r.tier === 'any_drop' ? 3 : weakLow ? 2 : 0);
  const [first, ...rest] = [...(low ? [low] : []), ...newer].sort((a, b) => rank(a) - rank(b));
  const also = rest.length > 0 ? `. Also: ${rest.map(r => lowerFirst(r.context)).join('; ')}` : '';
  return { tier: first.tier, context: first.context + also };
}
