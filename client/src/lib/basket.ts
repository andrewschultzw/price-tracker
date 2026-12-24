import type { Project, BasketMember, CompositeVerdictTier } from '../types';
import { formatMoney } from './money';

/**
 * The currency a basket's total and target are in: every item's. Null when
 * the items are in different currencies (their prices can't be added; the
 * server never fires the basket then). Dollars for an empty basket.
 */
export function basketCurrency(members: BasketMember[]): string | null {
  const currencies = new Set(members.map(m => m.currency ?? 'USD'));
  if (currencies.size === 0) return 'USD';
  return currencies.size === 1 ? [...currencies][0] : null;
}

/** A basket amount in its currency; a plain number when the items' currencies differ. */
export function formatBasketMoney(value: number, currency: string | null): string {
  return currency ? formatMoney(value, currency) : value.toFixed(2);
}

/**
 * Sums member.last_price across all members. Returns null if any member has
 * no last_price, or the members are in different currencies — same gating
 * as the server-side basket eligibility check (which refuses to fire alerts
 * on a partial or mixed-currency basket).
 */
export function deriveBasketTotal(members: BasketMember[]): number | null {
  if (members.length === 0) return null;
  if (basketCurrency(members) === null) return null;
  if (members.some(m => m.last_price === null)) return null;
  return members.reduce((sum, m) => sum + (m.last_price as number), 0);
}

/**
 * Composite project verdict computed deterministically from member verdicts
 * and basket eligibility. Mirrors the spec rules:
 *   HOLD if total is missing or above target
 *   WAIT if any member is at a high price
 *   BUY otherwise
 * Pure — no Claude call, no server round-trip.
 */
export function deriveCompositeVerdict(project: Project, members: BasketMember[]): CompositeVerdictTier {
  const total = deriveBasketTotal(members);
  if (total === null || total > project.target_total) return 'HOLD';
  if (members.some(m => m.ai_verdict_tier === 'WAIT')) return 'WAIT';
  return 'BUY';
}

/** What that verdict says about the project: its total, not whether prices are good. */
export function compositeLabel(project: Project, members: BasketMember[]): string {
  const total = deriveBasketTotal(members);
  if (total === null) return 'No total';
  if (total > project.target_total) return 'Over target';
  return deriveCompositeVerdict(project, members) === 'WAIT' ? 'On target, with a high price' : 'On target';
}
