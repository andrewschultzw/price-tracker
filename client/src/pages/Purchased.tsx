import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Trash2 } from 'lucide-react';
import { listPurchases, deletePurchase as apiDeletePurchase } from '../api';
import type { PurchaseWithTracker } from '../types';
import { savedAmount } from '../types';
import { formatMoney, formatTotals, purchaseCurrency, totalsByCurrency } from '../lib/money';
import useTitle from '../useTitle';
import { SafeLink } from '../components/SafeLink';
import { LoadFailed } from '../components/LoadFailed';
import { errorText } from '../lib/error-text';
import { formatPurchaseDay } from '../lib/purchase-date';

/**
 * Derive a human label from the raw URL the server returns in
 * `seller_label`. The server aliases `tracker_urls.url AS seller_label`,
 * so callers always get the raw URL; we shorten it to the hostname for
 * display, falling back to "—" when the value is missing or unparseable.
 */
function sellerDisplay(raw: string | null): string {
  if (!raw) return '—';
  try {
    return new URL(raw).hostname.replace(/^www\./, '');
  } catch {
    return raw;
  }
}

export default function Purchased() {
  // Null until they have loaded.
  const [rows, setRows] = useState<PurchaseWithTracker[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  useTitle('Purchased');

  const load = () => listPurchases({ limit: 200 }).then(
    r => { setRows(r.purchases); setLoadError(null); },
    e => { setLoadError(errorText(e)); },
  );
  useEffect(() => { load(); }, []);

  if (loadError) return <LoadFailed what="your purchases" reason={loadError} onRetry={load} />;
  if (rows === null) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>;
  }

  if (rows.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-80 gap-3 text-text-muted">
        <h1 className="text-2xl font-bold text-text">Purchased</h1>
        <p>No purchases yet — log one from any tracker detail page.</p>
      </div>
    );
  }

  // Purchases in several stores' currencies are totalled apart: "$40.00 + £12.00".
  const totalSaved = totalsByCurrency(rows, savedAmount, purchaseCurrency);
  const counts = totalsByCurrency(rows, () => 1, purchaseCurrency);
  const avg = new Map([...totalSaved].map(([c, total]) => [c, total / counts.get(c)!]));

  async function onDelete(id: number) {
    if (!confirm('Delete this purchase? If it was the only one for its tracker, the tracker will be re-activated.')) return;
    setDeleteError(null);
    try {
      await apiDeletePurchase(id);
      setRows(prev => prev && prev.filter(r => r.id !== id));
    } catch (e) {
      setDeleteError(errorText(e));
    }
  }

  return (
    <div>
      <h1 className="text-2xl font-bold mb-6">Purchased</h1>

      {deleteError && (
        <p role="alert" className="mb-4 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">
          Couldn't delete that purchase. {deleteError}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
        <Stat label="TOTAL SAVED" value={formatTotals(totalSaved)} valueClass="text-success" />
        <Stat label="PURCHASES" value={String(rows.length)} />
        <Stat label="AVG PER PURCHASE" value={formatTotals(avg)} />
      </div>

      <div className="bg-surface border border-border rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-text-muted text-xs border-b border-border bg-bg/50">
                <th className="text-left py-2 px-3 font-medium">Product</th>
                <th className="text-left py-2 px-3 font-medium">Seller</th>
                <th className="text-right py-2 px-3 font-medium">Paid</th>
                <th className="text-right py-2 px-3 font-medium">First seen</th>
                <th className="text-right py-2 px-3 font-medium">Saved</th>
                <th className="text-right py-2 px-3 font-medium">Qty</th>
                <th className="text-left py-2 px-3 font-medium">Date</th>
                <th className="py-2 px-3 w-10"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} className="border-b border-border/50 last:border-b-0 hover:bg-surface-hover/40">
                  <td className="py-2 px-3">
                    <Link to={`/tracker/${r.tracker_id}`} className="text-text hover:text-primary no-underline">
                      {r.tracker_name}
                    </Link>
                  </td>
                  <td className="py-2 px-3 text-text-muted">
                    <SafeLink href={r.seller_label} className="hover:text-primary hover:underline">{sellerDisplay(r.seller_label)}</SafeLink>
                  </td>
                  <td className="py-2 px-3 text-right font-medium">{formatMoney(r.purchase_price, purchaseCurrency(r))}</td>
                  <td className="py-2 px-3 text-right text-text-muted">{formatMoney(r.first_price, purchaseCurrency(r))}</td>
                  <td className="py-2 px-3 text-right text-success font-medium">{formatMoney(savedAmount(r), purchaseCurrency(r))}</td>
                  <td className="py-2 px-3 text-right">{r.quantity}</td>
                  <td className="py-2 px-3 text-text-muted whitespace-nowrap">
                    {formatPurchaseDay(r)}
                  </td>
                  <td className="py-2 px-3 text-right">
                    <button
                      onClick={() => onDelete(r.id)}
                      className="p-1 rounded text-text-muted hover:text-danger hover:bg-danger/10 transition-colors"
                      title="Delete this purchase"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, valueClass }: { label: string; value: string; valueClass?: string }) {
  return (
    <div className="bg-surface border border-border rounded-xl p-4">
      <div className="text-xs text-text-muted uppercase tracking-wide">{label}</div>
      <div className={`text-2xl font-bold mt-1 ${valueClass ?? ''}`}>{value}</div>
    </div>
  );
}
