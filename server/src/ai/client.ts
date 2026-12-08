// server/src/ai/client.ts
import Anthropic from '@anthropic-ai/sdk';
import { AIGenerationError } from './types.js';
import type { AIGenerationCategory } from './types.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

export interface ClaudePromptInput {
  system: Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }>;
  user: string;
  maxTokens: number;
  maxOutputChars: number;
  promptName: 'verdict' | 'summary' | 'alert';
}

export interface ClaudeResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
}

const BANNED_PHRASES = [
  /\bas an ai\b/i,
  /\bi cannot\b/i,
  /\bi'm sorry\b/i,
  /\bi am unable\b/i,
];

let clientInstance: Anthropic | null = null;
function getClient(): Anthropic {
  if (!clientInstance) {
    clientInstance = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return clientInstance;
}

export function _resetClientForTesting(): void {
  clientInstance = null;
}

// Per-route request settings. Haiku 5.5 and Sonnet 5.5 think by default, and
// thinking counts toward max_tokens, which these prompts keep tiny (60-220).
// - Haiku routes: thinking off at low effort, the way Haiku 4.5 ran, so alert
//   copy stays well inside its 3s timeout.
// - Sonnet 5.5 rejects thinking {type:'disabled'} (its off switch,
//   'between_tools', needs a newer SDK), so the summary route runs adaptive at
//   low effort and its prompt leaves room for thinking (prompts.ts).
type RouteSettings = Pick<
  Anthropic.MessageCreateParamsNonStreaming,
  'model' | 'thinking' | 'output_config'
>;

function routeSettings(promptName: ClaudePromptInput['promptName']): RouteSettings {
  if (promptName === 'summary') {
    return {
      model: config.aiSummaryModel,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    };
  }
  return {
    model: config.aiModel,
    thinking: { type: 'disabled' },
    output_config: { effort: 'low' },
  };
}

function categorize(err: unknown): AIGenerationCategory {
  if (err && typeof err === 'object' && 'status' in err) {
    const status = (err as { status?: number }).status;
    if (status === 429) return 'rate_limit';
    if (status === 408) return 'timeout';
  }
  if (err instanceof Error && /timeout|timed out/i.test(err.message)) return 'timeout';
  return 'api_error';
}

function validate(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed) throw new AIGenerationError('validation_error', 'empty output');
  if (trimmed.length > maxChars) {
    throw new AIGenerationError(
      'validation_error',
      `oversized output (${trimmed.length} > ${maxChars})`,
    );
  }
  for (const re of BANNED_PHRASES) {
    if (re.test(trimmed)) {
      throw new AIGenerationError('validation_error', `banned phrase matched: ${re}`);
    }
  }
  return trimmed;
}

async function callOnce(input: ClaudePromptInput, shorten: boolean): Promise<ClaudeResponse> {
  const startMs = Date.now();
  const userText = shorten
    ? `${input.user}\n\nIMPORTANT: be shorter than your previous attempt — output must be under ${input.maxOutputChars} characters.`
    : input.user;

  const resp = await getClient().messages.create({
    ...routeSettings(input.promptName),
    max_tokens: input.maxTokens,
    system: input.system,
    messages: [{ role: 'user', content: userText }],
  });

  if (resp.stop_reason === 'refusal') {
    throw new AIGenerationError(
      'refusal',
      `model declined (${resp.stop_details?.category ?? 'no category'})`,
    );
  }

  // A response can begin with thinking blocks: take the answer from text blocks only.
  const text = (resp.content ?? [])
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('');
  const usage = resp.usage as
    | { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
    | undefined;

  return {
    text: validate(text, input.maxOutputChars),
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cachedTokens: usage?.cache_read_input_tokens ?? 0,
    latencyMs: Date.now() - startMs,
  };
}

export interface ClaudeJsonInput {
  system: string;
  user: string;
  /** JSON schema for output_config.format (structured outputs). */
  schema: Record<string, unknown>;
  maxTokens: number;
  promptName: 'price_extract';
}

export interface ClaudeJsonResponse {
  /** The parsed JSON answer. Callers still validate its shape and values. */
  data: unknown;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
}

/**
 * One structured-output call on config.aiModel (Haiku), for answers the code
 * acts on rather than shows. Same kill switches and the same ai_call_ok
 * token log as callClaude. No retry and a short timeout (the SDK defaults
 * are 2 retries and 10 minutes, overridden per request below): the only
 * caller, the price-extraction fallback, runs inside a scrape-queue slot and
 * is optional, so a slow API must not hold the queue, and failing behaves
 * exactly as if AI were off. Throws AIGenerationError on every failure.
 */
export const CLAUDE_JSON_REQUEST_OPTIONS = { timeout: 15_000, maxRetries: 0 } as const;

export async function callClaudeJson(input: ClaudeJsonInput): Promise<ClaudeJsonResponse> {
  if (process.env.AI_ENABLED !== 'true') {
    throw new AIGenerationError('kill_switch', 'AI_ENABLED is false');
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new AIGenerationError('kill_switch', 'ANTHROPIC_API_KEY not set');
  }

  const startMs = Date.now();
  let resp: Anthropic.Message;
  try {
    resp = await getClient().messages.create({
      model: config.aiModel,
      thinking: { type: 'disabled' },
      max_tokens: input.maxTokens,
      system: input.system,
      messages: [{ role: 'user', content: input.user }],
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: input.schema },
      },
    }, CLAUDE_JSON_REQUEST_OPTIONS);
  } catch (err) {
    throw new AIGenerationError(categorize(err), 'structured call failed', err);
  }

  if (resp.stop_reason === 'refusal') {
    throw new AIGenerationError(
      'refusal',
      `model declined (${resp.stop_details?.category ?? 'no category'})`,
    );
  }
  if (resp.stop_reason === 'max_tokens') {
    throw new AIGenerationError('validation_error', 'structured output truncated at max_tokens');
  }

  const text = (resp.content ?? [])
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new AIGenerationError('validation_error', 'structured output was not JSON', err);
  }

  const usage = resp.usage as
    | { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number }
    | undefined;
  const result: ClaudeJsonResponse = {
    data,
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cachedTokens: usage?.cache_read_input_tokens ?? 0,
    latencyMs: Date.now() - startMs,
  };
  logger.info(
    {
      prompt: input.promptName,
      model: config.aiModel,
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
      cached_tokens: result.cachedTokens,
      latency_ms: result.latencyMs,
      status: 'success',
    },
    'ai_call_ok',
  );
  return result;
}

export async function callClaude(input: ClaudePromptInput): Promise<ClaudeResponse> {
  if (process.env.AI_ENABLED !== 'true') {
    throw new AIGenerationError('kill_switch', 'AI_ENABLED is false');
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new AIGenerationError('kill_switch', 'ANTHROPIC_API_KEY not set');
  }

  let firstErr: unknown = null;
  try {
    const result = await callOnce(input, false);
    logger.info(
      {
        prompt: input.promptName,
        model: routeSettings(input.promptName).model,
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        cached_tokens: result.cachedTokens,
        latency_ms: result.latencyMs,
        status: 'success',
      },
      'ai_call_ok',
    );
    return result;
  } catch (err) {
    firstErr = err;
    // A refusal won't change on a retry of the same prompt.
    if (err instanceof AIGenerationError && err.category === 'refusal') {
      logger.warn({ prompt: input.promptName, msg: err.message }, 'ai_call_refused');
      throw err;
    }
    if (err instanceof AIGenerationError && err.category === 'validation_error') {
      // Oversized or invalid output: retry with "be shorter" nudge
      try {
        const result = await callOnce(input, true);
        logger.info(
          { prompt: input.promptName, status: 'success_after_retry' },
          'ai_call_retry_ok',
        );
        return result;
      } catch (err2) {
        if (err2 instanceof AIGenerationError) throw err2;
        throw new AIGenerationError(categorize(err2), 'retry failed', err2);
      }
    }
    // Transient API error: back off then retry once
    await new Promise(r => setTimeout(r, 500));
    try {
      const result = await callOnce(input, false);
      logger.info(
        { prompt: input.promptName, status: 'success_after_retry' },
        'ai_call_retry_ok',
      );
      return result;
    } catch (err2) {
      if (err2 instanceof AIGenerationError) throw err2;
      throw new AIGenerationError(categorize(err2 ?? firstErr), 'second attempt failed', err2);
    }
  }
}
