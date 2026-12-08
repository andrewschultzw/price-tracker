import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIGenerationError } from './types.js';

const createMock = vi.fn();
vi.mock('@anthropic-ai/sdk', () => {
  return {
    default: class MockAnthropic {
      messages = { create: createMock };
    },
    Anthropic: class MockAnthropic {
      messages = { create: createMock };
    },
  };
});

import { callClaude, callClaudeJson, _resetClientForTesting } from './client.js';
import { config } from '../config.js';

const STUB_PROMPT = {
  system: [{ type: 'text', text: 'system block', cache_control: { type: 'ephemeral' } }],
  user: 'user block',
  maxTokens: 100,
  maxOutputChars: 150,
  promptName: 'verdict' as const,
};

beforeEach(() => {
  _resetClientForTesting();
  createMock.mockReset();
  process.env.AI_ENABLED = 'true';
  process.env.ANTHROPIC_API_KEY = 'test-key';
});

describe('callClaude', () => {
  it('returns the trimmed text on success', async () => {
    createMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: '  hello world  ' }],
      usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 90 },
    });
    const out = await callClaude(STUB_PROMPT);
    expect(out.text).toBe('hello world');
    expect(out.cachedTokens).toBe(90);
  });

  it('throws kill_switch when AI_ENABLED=false', async () => {
    process.env.AI_ENABLED = 'false';
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({
      name: 'AIGenerationError', category: 'kill_switch',
    });
  });

  it('throws kill_switch when ANTHROPIC_API_KEY is empty', async () => {
    process.env.ANTHROPIC_API_KEY = '';
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({ category: 'kill_switch' });
  });

  it('rejects oversized output (over maxOutputChars)', async () => {
    createMock.mockResolvedValue({
      content: [{ type: 'text', text: 'x'.repeat(200) }],
      usage: { input_tokens: 100, output_tokens: 200 },
    });
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({ category: 'validation_error' });
    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it('rejects empty output', async () => {
    createMock.mockResolvedValue({
      content: [{ type: 'text', text: '   ' }],
      usage: { input_tokens: 100, output_tokens: 5 },
    });
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({ category: 'validation_error' });
  });

  it('rejects banned phrases ("as an AI", "I cannot")', async () => {
    createMock.mockResolvedValue({
      content: [{ type: 'text', text: 'As an AI I cannot help' }],
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({ category: 'validation_error' });
  });

  it('retries once on transient error then succeeds', async () => {
    createMock
      .mockRejectedValueOnce(Object.assign(new Error('429 Rate limit'), { status: 429 }))
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: 'recovered' }],
        usage: { input_tokens: 100, output_tokens: 5 },
      });
    const out = await callClaude(STUB_PROMPT);
    expect(out.text).toBe('recovered');
    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it('throws rate_limit category after both attempts fail with 429', async () => {
    const err = Object.assign(new Error('429'), { status: 429 });
    createMock.mockRejectedValue(err);
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({ category: 'rate_limit' });
    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it('throws api_error for non-rate-limit failures', async () => {
    createMock.mockRejectedValue(new Error('boom'));
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({ category: 'api_error' });
  });

  it('reads the answer from text blocks even when a thinking block comes first', async () => {
    createMock.mockResolvedValueOnce({
      content: [
        { type: 'thinking', thinking: '', signature: 'sig' },
        { type: 'text', text: 'Good time to buy.' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const out = await callClaude(STUB_PROMPT);
    expect(out.text).toBe('Good time to buy.');
  });

  it('sends verdict and alert prompts to the Haiku model with thinking off at low effort', async () => {
    createMock.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await callClaude(STUB_PROMPT);
    await callClaude({ ...STUB_PROMPT, promptName: 'alert' });
    for (const [params] of createMock.mock.calls) {
      expect(params.model).toBe('claude-haiku-5-5');
      expect(params.thinking).toEqual({ type: 'disabled' });
      expect(params.output_config).toEqual({ effort: 'low' });
      expect(params.max_tokens).toBe(STUB_PROMPT.maxTokens);
    }
  });

  it('sends summary prompts to the Sonnet model with adaptive thinking at low effort', async () => {
    createMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'summary' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await callClaude({ ...STUB_PROMPT, promptName: 'summary' });
    const [params] = createMock.mock.calls[0];
    expect(params.model).toBe('claude-sonnet-5-5');
    expect(params.thinking).toEqual({ type: 'adaptive' });
    expect(params.output_config).toEqual({ effort: 'low' });
  });

  it('throws refusal without retrying when the model declines', async () => {
    createMock.mockResolvedValue({
      content: [],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'general_harms', explanation: null },
      usage: { input_tokens: 100, output_tokens: 0 },
    });
    await expect(callClaude(STUB_PROMPT)).rejects.toMatchObject({ category: 'refusal' });
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});

describe('callClaudeJson', () => {
  const INPUT = {
    system: 'read the page',
    user: 'page text',
    schema: { type: 'object', properties: { price: { type: ['string', 'null'] } }, required: ['price'], additionalProperties: false },
    maxTokens: 300,
    promptName: 'price_extract' as const,
  };

  it('asks for structured output on the configured Haiku model and parses the JSON', async () => {
    createMock.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"price":"$9.99"}' }],
      usage: { input_tokens: 800, output_tokens: 12 },
    });
    const out = await callClaudeJson(INPUT);
    expect(out.data).toEqual({ price: '$9.99' });
    expect(out.inputTokens).toBe(800);
    const req = createMock.mock.calls[0][0];
    expect(req.model).toBe(config.aiModel);
    expect(req.output_config.format).toEqual({ type: 'json_schema', schema: INPUT.schema });
    // A short timeout and no SDK retries, so a slow API can't hold a scrape slot.
    expect(createMock.mock.calls[0][1]).toEqual({ timeout: 15_000, maxRetries: 0 });
  });

  it('honours the kill switches without calling the API', async () => {
    process.env.AI_ENABLED = 'false';
    await expect(callClaudeJson(INPUT)).rejects.toMatchObject({ category: 'kill_switch' });
    process.env.AI_ENABLED = 'true';
    delete process.env.ANTHROPIC_API_KEY;
    await expect(callClaudeJson(INPUT)).rejects.toMatchObject({ category: 'kill_switch' });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('turns refusals, truncation, bad JSON and API errors into AIGenerationError, with no retry', async () => {
    createMock.mockResolvedValueOnce({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] });
    await expect(callClaudeJson(INPUT)).rejects.toMatchObject({ category: 'refusal' });
    createMock.mockResolvedValueOnce({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"pri' }] });
    await expect(callClaudeJson(INPUT)).rejects.toMatchObject({ category: 'validation_error' });
    createMock.mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] });
    await expect(callClaudeJson(INPUT)).rejects.toMatchObject({ category: 'validation_error' });
    createMock.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }));
    await expect(callClaudeJson(INPUT)).rejects.toMatchObject({ category: 'rate_limit' });
    expect(createMock).toHaveBeenCalledTimes(4);
  });
});
