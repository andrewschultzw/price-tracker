// server/src/ai/prompts.ts
import type { Signals, ReasonKey, VerdictTier, PriceObservation } from './types.js';
import type { ClaudePromptInput } from './client.js';
import type { Confidence } from './confidence.js';
import type { Project, BasketState, BasketMember } from '../projects/types.js';

const TONE_BLOCK = `You are the deal-advisor inside a price-tracking app. Your tone is terse, factual, and helpful — like a knowledgeable friend texting a one-liner. Never use marketing language ("amazing deal!", "incredible savings!"). Never use exclamation points. Never reference yourself or the LLM nature of your output.`;

const HALLUCINATION_GUARD = `STRICT RULE: Every quantitative claim in your output (percentile rankings, day counts, money amounts, "X-month low" phrases) must correspond to a value present in the signals object you are given. Do not invent percentiles, time windows, or comparisons not provided. If a signal is null, do not reference it. Only use values present in the signals object.

Money amounts are in the ISO 4217 currency given as "currency" (US dollars when it is absent). Write each amount with that currency's sign (for example £ for GBP, € for EUR, CA$ for CAD); never write "$" for a currency other than USD.`;

const REASON_KEY_GLOSSARY = `reasonKey meanings:
- gathering_data: not enough history yet
- at_all_time_low: current price is at or within 2% of the all-time low
- in_bottom_decile: current price is in the lowest 10% of all observed prices
- below_threshold_at_window_low: price below user's threshold AND at the 30-day low
- fake_msrp_or_near_high: current is suspiciously close to all-time high (markup not deal)
- rising_trend: 30-day trend is rising and current is in the top 30%
- at_30d_low: current is at the 30-day window low (modest deal)
- no_notable_signal: nothing stands out`;

function ephemeralSystem(text: string): ClaudePromptInput['system'] {
  return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}

export function buildVerdictPrompt(
  signals: Signals,
  tier: VerdictTier,
  reasonKey: ReasonKey,
): ClaudePromptInput {
  const systemText = `${TONE_BLOCK}

You are composing a one-sentence reason for a BUY/WAIT/HOLD verdict pill on a tracker card. Length: max 150 characters. Output the sentence only — no quotes, no labels, no preamble.

${REASON_KEY_GLOSSARY}

${HALLUCINATION_GUARD}`;

  const userText = `${JSON.stringify({ tier, reasonKey, signals }, null, 2)}

Compose the reason sentence.`;

  return {
    system: ephemeralSystem(systemText),
    user: userText,
    maxTokens: 80,
    maxOutputChars: 150,
    promptName: 'verdict',
  };
}

export function buildSummaryPrompt(
  signals: Signals,
  recentObservations: PriceObservation[],
): ClaudePromptInput {
  const systemText = `${TONE_BLOCK}

You are composing a 2-4 sentence narrative summary of a product's price story for a tracker detail page. Cover (when relevant): price range, recency of low, dwell behavior at low, fake-MSRP vs. real-discount distinction, trend. Length: max 400 characters. Output the paragraph only — no headings, no labels.

${HALLUCINATION_GUARD}`;

  const obs = recentObservations.slice(-30).map(o => ({ p: o.price, t: o.recorded_at }));

  const userText = `${JSON.stringify({ signals, recent_observations: obs }, null, 2)}

Compose the summary.`;

  return {
    system: ephemeralSystem(systemText),
    user: userText,
    // Runs on Sonnet 5.5 with adaptive thinking (client.ts routeSettings), which
    // counts toward max_tokens. The paragraph itself is ~100 tokens and the
    // 400-char check below is the real length limit.
    maxTokens: 2048,
    maxOutputChars: 400,
    promptName: 'summary',
  };
}

export interface AlertCopyContext {
  /** For logs only; never sent to the model. */
  trackerId: number;
  trackerName: string;
  oldPrice: number;
  newPrice: number;
  signals: Signals;
  reasonKey: ReasonKey;
  // Optional pre-computed deterministic confidence — when provided, it's
  // included in the cached signals block so the LLM can narrate naturally
  // ("Strong buy — 12-month low, first time in 4 months."). Zero new
  // tokens at runtime since the block is ephemeral-cached.
  confidence?: Confidence | null;
  /** The alert's price's currency (its store's); else the signals', else USD. */
  currency?: string;
}

export function buildAlertCopyPrompt(ctx: AlertCopyContext): ClaudePromptInput {
  const systemText = `${TONE_BLOCK}

You are composing a one-sentence punchy line to append to a price-drop alert. Reference the most striking signal (e.g., "12-month low", "matches February's drop", "first time below <price>"). Length: max 120 characters. Output the sentence only.

${REASON_KEY_GLOSSARY}

${HALLUCINATION_GUARD}`;

  const userText = `${JSON.stringify({
    tracker: ctx.trackerName,
    currency: ctx.currency ?? ctx.signals.currency ?? 'USD',
    old_price: ctx.oldPrice,
    new_price: ctx.newPrice,
    reasonKey: ctx.reasonKey,
    signals: ctx.signals,
    confidence: ctx.confidence ?? null,
  }, null, 2)}

Compose the alert line.`;

  return {
    system: ephemeralSystem(systemText),
    user: userText,
    maxTokens: 60,
    maxOutputChars: 120,
    promptName: 'alert',
  };
}

export interface BasketAlertCopyContext {
  project: Project;
  basket: BasketState;
  members: BasketMember[];
}

export function buildBasketAlertCopyPrompt(ctx: BasketAlertCopyContext): ClaudePromptInput {
  const systemText = `${TONE_BLOCK}

You are composing a one-sentence punchy line to append to a "bundle ready" alert. The user has set a target total budget for a basket of products, and the basket has just dropped at or below the target. Reference the most striking signal across the basket — e.g. the savings amount, the number of items at recent lows, or the largest individual contributor to the savings. Length: max 120 characters. Output the sentence only — no quotes, no labels, no preamble.

${HALLUCINATION_GUARD}`;

  const userText = `${JSON.stringify({
    project_name: ctx.project.name,
    currency: ctx.basket.currency ?? 'USD',
    basket_total: ctx.basket.total,
    target_total: ctx.basket.target_total,
    savings: ctx.basket.total !== null ? ctx.basket.target_total - ctx.basket.total : null,
    item_count: ctx.basket.item_count,
    members: ctx.members.map(m => ({
      name: m.tracker_name,
      price: m.last_price,
      verdict: m.ai_verdict_tier,
    })),
  }, null, 2)}

Compose the alert line.`;

  return {
    system: ephemeralSystem(systemText),
    user: userText,
    maxTokens: 60,
    maxOutputChars: 120,
    promptName: 'alert',
  };
}
