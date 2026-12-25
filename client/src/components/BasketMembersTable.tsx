import { useState } from 'react';
import type { BasketMember } from '../types';
import { VerdictPill } from './VerdictPill';
import { updateProjectTracker, removeProjectTracker } from '../api';
import { noPriceTitle, priceLabel } from '../lib/condition';
import { formatMoney } from '../lib/money';
import { errorText } from '../lib/error-text';

interface Props {
  projectId: number;
  members: BasketMember[];
  onChange: () => void;
}

export function BasketMembersTable({ projectId, members, onChange }: Props) {
  const [editingCeiling, setEditingCeiling] = useState<number | null>(null);
  const [ceilingInput, setCeilingInput] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function saveCeiling(trackerId: number) {
    setError(null);
    try {
      const value = ceilingInput.trim() === '' ? null : Number(ceilingInput);
      if (value !== null && (!Number.isFinite(value) || value <= 0)) {
        setError("The most you'd pay must be more than 0.");
        return;
      }
      await updateProjectTracker(projectId, trackerId, { per_item_ceiling: value });
      setEditingCeiling(null);
      onChange();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function handleRemove(trackerId: number) {
    if (!confirm('Take this item out of the project?')) return;
    setError(null);
    try {
      await removeProjectTracker(projectId, trackerId);
      onChange();
    } catch (e) {
      setError(errorText(e));
    }
  }

  if (members.length === 0) {
    return <div className="text-text-muted text-sm py-4">No items yet. Click "Add item" to start.</div>;
  }

  return (
    <div>
      {error && <div className="text-danger text-sm mb-2">{error}</div>}
      <ul className="divide-y divide-border">
        {members.map(m => (
          <li key={m.tracker_id} className="py-3 flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-0 basis-40">
              <a
                href={`/tracker/${m.tracker_id}`}
                className="block font-medium text-text hover:text-primary truncate"
              >
                {m.tracker_name}
              </a>
              {m.ai_verdict_tier && (
                <p className="text-xs text-text-muted">{m.ai_verdict_reason}</p>
              )}
              {m.price_gap && (
                <p className="text-xs text-warning">
                  {noPriceTitle(m.price_gap)}{m.last_price !== null && ', so the last one read is used'}
                </p>
              )}
            </div>
            <span className="text-text font-semibold tabular-nums">
              {m.last_price !== null ? formatMoney(m.last_price, m.currency ?? 'USD') : '—'}
              {m.last_price !== null && priceLabel(m.price_condition) && (
                <span className="text-xs font-normal text-text-muted"> {priceLabel(m.price_condition)}</span>
              )}
            </span>
            <VerdictPill tier={m.ai_verdict_tier} reasonKey={m.ai_verdict_reason_key} size="sm" />
            {editingCeiling === m.tracker_id ? (
              <input
                autoFocus
                type="number"
                step="0.01"
                value={ceilingInput}
                onChange={e => setCeilingInput(e.target.value)}
                onBlur={() => saveCeiling(m.tracker_id)}
                onKeyDown={e => { if (e.key === 'Enter') saveCeiling(m.tracker_id); }}
                className="w-36 bg-bg border border-border rounded px-2 py-1 text-sm"
                placeholder="Most you'd pay"
              />
            ) : (
              <button
                onClick={() => {
                  setEditingCeiling(m.tracker_id);
                  setCeilingInput(m.per_item_ceiling !== null ? String(m.per_item_ceiling) : '');
                }}
                className="text-xs px-2 py-0.5 rounded border border-border text-text-muted hover:border-primary"
              >
                {m.per_item_ceiling !== null ? `most you'd pay: ${formatMoney(m.per_item_ceiling, m.currency ?? 'USD')}` : "+ most you'd pay"}
              </button>
            )}
            <button
              onClick={() => handleRemove(m.tracker_id)}
              className="text-text-muted hover:text-danger text-sm"
              title="Remove from project"
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
