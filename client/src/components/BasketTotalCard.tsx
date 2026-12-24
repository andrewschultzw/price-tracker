import type { Project, BasketMember } from '../types';
import { basketCurrency, compositeLabel, deriveBasketTotal, deriveCompositeVerdict, formatBasketMoney } from '../lib/basket';
import { formatTotals, totalsByCurrency } from '../lib/money';
import { VerdictPill } from './VerdictPill';

interface Props {
  project: Project;
  members: BasketMember[];
}

export function BasketTotalCard({ project, members }: Props) {
  const total = deriveBasketTotal(members);
  const currency = basketCurrency(members);
  // Items in different currencies: a figure per currency, no single total.
  const priced = members.filter(m => m.last_price !== null);
  const mixed = currency === null
    ? formatTotals(totalsByCurrency(priced, m => m.last_price as number, m => m.currency ?? 'USD'))
    : null;
  const verdict = deriveCompositeVerdict(project, members);
  const gap = total !== null ? total - project.target_total : null;
  const pct = total !== null ? Math.min(100, Math.round((total / project.target_total) * 100)) : 0;

  return (
    <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <VerdictPill tier={verdict} label={compositeLabel(project, members)} size="md" />
        <div className="text-2xl font-bold">
          {total !== null ? formatBasketMoney(total, currency) : (mixed || '—')}{' '}
          <span className="text-base font-normal text-text-muted">
            / {formatBasketMoney(project.target_total, currency)}
          </span>
        </div>
        {gap !== null && (
          <div className={`text-sm font-medium ${gap > 0 ? 'text-warning' : 'text-success'}`}>
            {gap > 0 ? `▲ ${formatBasketMoney(gap, currency)} over target` : `▼ ${formatBasketMoney(Math.abs(gap), currency)} under target`}
          </div>
        )}
        {mixed !== null && (
          <div className="text-sm text-text-muted">Items in different currencies: no single total, and no bundle alert.</div>
        )}
      </div>
      <div className="w-full h-2 bg-bg rounded overflow-hidden">
        <div
          className={`h-full transition-all ${verdict === 'BUY' ? 'bg-success' : verdict === 'WAIT' ? 'bg-warning' : 'bg-text-muted'}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="text-xs text-text-muted mt-1">{pct}%</div>
    </div>
  );
}
