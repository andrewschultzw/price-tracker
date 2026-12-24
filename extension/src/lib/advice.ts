import type { Tracker } from '../types/api';

/** The words the site uses for the same advice (client/src/lib/advice.ts). */
export function adviceLabel(tier: NonNullable<Tracker['ai_verdict_tier']>, reasonKey?: string | null): string {
  if (tier === 'BUY') return 'Good price';
  if (tier === 'WAIT') return 'High price';
  return reasonKey === 'gathering_data' ? 'Not enough history yet' : 'Usual price';
}
