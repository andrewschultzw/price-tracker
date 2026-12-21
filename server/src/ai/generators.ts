// server/src/ai/generators.ts
import { computeSignals } from './signals.js';
import { signalsToVerdict } from './verdict.js';
import { buildVerdictPrompt, buildSummaryPrompt, buildAlertCopyPrompt } from './prompts.js';
import type { AlertCopyContext } from './prompts.js';
import { callClaude } from './client.js';
import type { ClaudeResponse, ClaudePromptInput } from './client.js';
import { AIGenerationError } from './types.js';
import {
  getTrackerById,
  getRecentSuccessfulPricesForTracker,
  getOverlapForTracker,
  updateTrackerAIVerdict,
  updateTrackerAISummary,
  incrementAIFailureCount,
  storeCurrency,
} from '../db/queries.js';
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
  signals.currency = storeCurrency(tracker.normalized_url, tracker.url);

  return { tracker, signals, observations };
}

export async function generateVerdictForTracker(trackerId: number): Promise<void> {
  try {
    const ctx = await loadSignalsForTracker(trackerId);
    if (!ctx) return;

    const verdict = signalsToVerdict(ctx.signals);
    const prompt = buildVerdictPrompt(ctx.signals, verdict.tier, verdict.reasonKey);

    const resp = await clientFn(prompt);
    updateTrackerAIVerdict(trackerId, {
      tier: verdict.tier,
      reason: resp.text,
      reasonKey: verdict.reasonKey,
      signalsJson: JSON.stringify(ctx.signals),
    });
  } catch (err) {
    if (err instanceof AIGenerationError) {
      logger.warn({ tracker_id: trackerId, category: err.category, msg: err.message }, 'ai_verdict_failed');
      incrementAIFailureCount(trackerId);
      return;
    }
    logger.error({ tracker_id: trackerId, err: String(err) }, 'ai_verdict_unexpected');
    incrementAIFailureCount(trackerId);
  }
}

export async function generateSummaryForTracker(trackerId: number): Promise<void> {
  try {
    const ctx = await loadSignalsForTracker(trackerId);
    if (!ctx) return;

    const prompt = buildSummaryPrompt(ctx.signals, ctx.observations);
    const resp = await clientFn(prompt);
    updateTrackerAISummary(trackerId, resp.text);
  } catch (err) {
    // Symmetric with generateVerdictForTracker — both writers feed the
    // same ai_failure_count column, which gates verdict-failure circuit
    // breaking. A run of summary failures should bump the same counter.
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

// Helper used by cron.ts to compute signals + verdict for the alert path
// without re-querying. Returns null when sparse.
export async function computeSignalsAndVerdictForTracker(trackerId: number) {
  const ctx = await loadSignalsForTracker(trackerId);
  if (!ctx) return null;
  return { signals: ctx.signals, verdict: signalsToVerdict(ctx.signals) };
}
