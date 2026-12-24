// server/src/ai/generators.ts
import { computeSignals } from './signals.js';
import { adviceWindowStart, judgePrice } from './verdict.js';
import { buildSummaryPrompt, buildAlertCopyPrompt } from './prompts.js';
import type { AlertCopyContext } from './prompts.js';
import { callClaude } from './client.js';
import type { ClaudeResponse, ClaudePromptInput } from './client.js';
import { AIGenerationError } from './types.js';
import type { Verdict } from './types.js';
import {
  getTrackerById,
  getRecentSuccessfulPricesForTracker,
  getOverlapForTracker,
  updateTrackerAISummary,
  incrementAIFailureCount,
  storeCurrency,
} from '../db/queries.js';
import { getDailyLows } from '../db/advice.js';
import { logger } from '../logger.js';

let clientFn: (input: ClaudePromptInput) => Promise<ClaudeResponse> = callClaude;
export function _setClientForTesting(fn: (input: ClaudePromptInput) => Promise<ClaudeResponse>): void {
  clientFn = fn;
}

const HISTORY_WINDOW_DAYS = 365;

async function loadSignalsForTracker(trackerId: number) {
  const tracker = getTrackerById(trackerId);
  if (!tracker || tracker.last_price === null) return null;

  const cutoff = Date.now() - HISTORY_WINDOW_DAYS * 86_400_000;
  const observations = getRecentSuccessfulPricesForTracker(trackerId, cutoff);

  // Cohort signal: MIN(last_price) across all users tracking the same
  // normalized URL (self included). Null when the tracker has no owner
  // (legacy row) or no peer data. Lets Claude reference "lower than
  // others have seen" in verdict prose.
  const communityLow = tracker.user_id !== null
    ? getOverlapForTracker(trackerId, tracker.user_id)?.communityLow ?? null
    : null;

  const signals = computeSignals(
    observations,
    tracker.last_price,
    tracker.threshold_price ?? null,
    Date.now(),
    communityLow,
  );
  if (!signals) return null;
  // The tracker's store's currency, so the model and the confidence reasons
  // write its prices with the right sign.
  const currency = storeCurrency(tracker.normalized_url, tracker.url);
  signals.currency = currency;

  const now = Date.now();
  const days = getDailyLows([trackerId], adviceWindowStart(now)).get(trackerId)!;
  const judge = (price: number) => judgePrice(price, days, now, currency);
  signals.usual_price = judge(tracker.last_price).usualPrice;

  return { signals, observations, currency, judge };
}

export async function generateSummaryForTracker(trackerId: number): Promise<void> {
  try {
    const ctx = await loadSignalsForTracker(trackerId);
    if (!ctx) return;

    const prompt = buildSummaryPrompt(ctx.signals, ctx.observations);
    const resp = await clientFn(prompt);
    updateTrackerAISummary(trackerId, resp.text, JSON.stringify(ctx.signals));
  } catch (err) {
    if (err instanceof AIGenerationError) {
      logger.warn({ tracker_id: trackerId, category: err.category }, 'ai_summary_failed');
      incrementAIFailureCount(trackerId);
      return;
    }
    logger.error({ tracker_id: trackerId, err: String(err) }, 'ai_summary_unexpected');
    incrementAIFailureCount(trackerId);
  }
}

export async function generateAlertCopy(ctx: AlertCopyContext): Promise<string | null> {
  try {
    const prompt = buildAlertCopyPrompt(ctx);
    const resp = await clientFn(prompt);
    return resp.text.trim();
  } catch (err) {
    if (err instanceof AIGenerationError) {
      logger.info({ trackerId: ctx.trackerId, category: err.category }, 'ai_alert_copy_skip');
      return null;
    }
    logger.error({ trackerId: ctx.trackerId, err: String(err) }, 'ai_alert_copy_unexpected');
    return null;
  }
}

/**
 * For an alert: the tracker's signals, and the verdict on the alert's own
 * price (one seller's; the tracker's shown price may be another's). A seller
 * in another currency can't be compared, so it gets no verdict. Null when
 * there are too few prices.
 */
export async function computeSignalsAndVerdictForTracker(
  trackerId: number,
  alert: { price: number; currency: string },
) {
  const ctx = await loadSignalsForTracker(trackerId);
  if (!ctx) return null;
  const verdict: Verdict | null = alert.currency === ctx.currency ? ctx.judge(alert.price) : null;
  return { signals: ctx.signals, verdict };
}
