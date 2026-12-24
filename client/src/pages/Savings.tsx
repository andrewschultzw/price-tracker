import { useEffect, useState } from 'react';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import { getPublicSavings } from '../api';
import type { SavingsSummary } from '../types';
import { currencySymbol, formatMoney, formatTotals, savingsTotals } from '../lib/money';
import useTitle from '../useTitle';
import { LoadFailed } from '../components/LoadFailed';
import { errorText } from '../lib/error-text';
import { formatSavingsSince } from '../lib/purchase-date';

/**
 * Public-facing cumulative-savings page. Backed by
 * `/api/public/savings` — no auth, no PII (no product/retailer
 * names). Hero number on top, cumulative area chart below. Renders inside
 * App's shell like every other page, so visitors get the standard header
 * (and a way back into the app) whether or not they're signed in.
 */
export default function Savings() {
  const [data, setData] = useState<SavingsSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  useTitle('Savings');

  const load = () => getPublicSavings().then(
    d => { setData(d); setError(null); },
    e => { setError(errorText(e)); },
  );
  useEffect(() => { load(); }, []);

  if (error) return <LoadFailed what="the savings" reason={error} onRetry={load} />;
  if (!data) {
    return <div className="max-w-3xl mx-auto p-8 text-center text-text-muted">Loading...</div>;
  }
  if (data.purchase_count === 0 || data.since === null) {
    return (
      <div className="max-w-3xl mx-auto p-8 text-center text-text-muted">
        No purchases yet — check back soon.
      </div>
    );
  }

  const since = formatSavingsSince(data.since, 'long');
  // A figure per currency: pounds and dollars can't be added. An older
  // server sends dollars only.
  const totals = savingsTotals(data);
  const byCurrency: Record<string, Array<{ month: string; saved: number }>> = { USD: data.monthly, ...data.monthly_by_currency };
  // Nothing saved yet in any currency: a flat dollar line, as before.
  const currencies = totals.size === 0
    ? ['USD']
    : [...totals.keys()].sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : (totals.get(b) ?? 0) - (totals.get(a) ?? 0)));
  // Cumulative running total per month and currency for the area chart, one
  // area each. Keeps the shape monotonically non-decreasing so the chart
  // reads as "growth over time" rather than "monthly burst".
  const months = [...new Set(currencies.flatMap(c => (byCurrency[c] ?? []).map(m => m.month)))].sort();
  const running = new Map<string, number>();
  const series = months.map(month => {
    const row: Record<string, string | number> = { month };
    for (const c of currencies) {
      const saved = (byCurrency[c] ?? []).find(m => m.month === month)?.saved ?? 0;
      running.set(c, (running.get(c) ?? 0) + saved);
      row[c] = running.get(c)!;
    }
    return row;
  });
  // One currency: its sign on the axis. Several: plain numbers there, and
  // each in its own currency in the tooltip.
  const axisCurrency = currencies.length === 1 ? currencies[0] : null;
  const COLORS = ['#22c55e', '#38bdf8', '#f59e0b', '#a78bfa'];

  return (
    <div className="max-w-3xl mx-auto px-4 py-12 text-center">
      <div className="text-5xl sm:text-6xl font-bold text-success tracking-tight">
        {formatTotals(totals, { grouped: true }) || formatMoney(0)}
      </div>
      <div className="text-text-muted mt-3">
        saved across {data.purchase_count} purchases since {since}
      </div>

      <div className="mt-12 h-64">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={series} margin={{ top: 5, right: 20, bottom: 5, left: 10 }}>
            <XAxis dataKey="month" stroke="#64748b" fontSize={12} tickLine={false} />
            <YAxis
              stroke="#64748b"
              fontSize={12}
              tickLine={false}
              tickFormatter={(v: number) => (axisCurrency ? `${currencySymbol(axisCurrency)}${v}` : String(v))}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: '#1e293b',
                border: '1px solid #334155',
                borderRadius: '8px',
                color: '#f1f5f9',
                fontSize: '13px',
              }}
              formatter={(v: unknown, name: unknown) => [
                formatMoney(Number(v), String(name)),
                currencies.length > 1 ? `Cumulative (${String(name)})` : 'Cumulative',
              ]}
            />
            {currencies.map((c, i) => (
              <Area key={c} type="monotone" dataKey={c} name={c} stroke={COLORS[i % COLORS.length]} fill={`${COLORS[i % COLORS.length]}33`} strokeWidth={2} />
            ))}
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
