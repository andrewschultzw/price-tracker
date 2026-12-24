import { adviceLabel, type AdviceTier } from '../lib/advice';

// The app is always dark, so no `dark:` variants: those follow the device,
// and on a light-mode one the words were too dim to read.
const TIER_STYLES: Record<AdviceTier, string> = {
  BUY: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
  WAIT: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
  HOLD: 'bg-slate-500/10 text-slate-300 border-slate-500/20',
};

interface Props {
  tier: AdviceTier | null;
  reasonKey?: string | null;
  /** Other words than the advice's own (a project's total). */
  label?: string;
  size?: 'sm' | 'md';
}

/** "Good price", "Usual price" or "High price". The reason goes beside it, as text. */
export function VerdictPill({ tier, reasonKey, label, size = 'sm' }: Props) {
  if (!tier) return null;
  const sizeClass = size === 'sm' ? 'px-1.5 py-0.5 text-xs' : 'px-2 py-1 text-sm';
  return (
    <span className={`inline-flex items-center rounded-md border font-medium whitespace-nowrap ${TIER_STYLES[tier]} ${sizeClass}`}>
      {label ?? adviceLabel(tier, reasonKey)}
    </span>
  );
}
