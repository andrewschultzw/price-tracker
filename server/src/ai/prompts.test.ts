import { describe, it, expect } from 'vitest';
import { buildVerdictPrompt, buildSummaryPrompt, buildAlertCopyPrompt, buildBasketAlertCopyPrompt } from './prompts.js';
import type { Signals } from './types.js';
import type { Project, BasketState, BasketMember } from '../projects/types.js';

const sampleSignals: Signals = {
  data_days: 90, data_points: 90, current_price: 279, all_time_low: 279, all_time_high: 389,
  current_percentile: 0.05,
  vs_30d_low: 1.0, vs_90d_low: 1.0, vs_all_time_low: 1.0, vs_all_time_high: 0.72,
  days_since_all_time_low: 0, days_at_current_or_lower: 1,
  times_at_or_below_current: 3, avg_dwell_days_at_low: 4,
  trend_30d: 'flat', consecutive_drops: 1,
  threshold: 300, pct_below_threshold: 7,
  community_low: 275, vs_community_low: 1.014,
};

describe('buildVerdictPrompt', () => {
  it('marks the system block as cache-controlled ephemeral', () => {
    const p = buildVerdictPrompt(sampleSignals, 'BUY', 'at_all_time_low');
    expect(p.system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('serializes signals in the user block as JSON', () => {
    const p = buildVerdictPrompt(sampleSignals, 'BUY', 'at_all_time_low');
    expect(p.user).toContain('"current_percentile": 0.05');
    expect(p.user).toContain('"reasonKey": "at_all_time_low"');
    expect(p.user).toContain('"tier": "BUY"');
  });

  it('system block contains hallucination guard wording', () => {
    const p = buildVerdictPrompt(sampleSignals, 'BUY', 'at_all_time_low');
    const sys = p.system[0].text;
    expect(sys).toMatch(/only use values present in the signals/i);
    expect(sys).toMatch(/do not invent/i);
  });

  it('system block declares the length limit', () => {
    const p = buildVerdictPrompt(sampleSignals, 'BUY', 'at_all_time_low');
    expect(p.system[0].text).toMatch(/150 char/i);
    expect(p.maxOutputChars).toBe(150);
  });

  it('promptName is "verdict"', () => {
    expect(buildVerdictPrompt(sampleSignals, 'BUY', 'at_all_time_low').promptName).toBe('verdict');
  });
});

describe('buildSummaryPrompt', () => {
  it('promptName is "summary" and limit is 400 chars', () => {
    const p = buildSummaryPrompt(sampleSignals, []);
    expect(p.promptName).toBe('summary');
    expect(p.maxOutputChars).toBe(400);
  });

  it('includes recent observations in user block', () => {
    const obs = [
      { price: 279, recorded_at: 1715000000000 },
      { price: 289, recorded_at: 1714000000000 },
    ];
    const p = buildSummaryPrompt(sampleSignals, obs);
    expect(p.user).toContain('279');
    expect(p.user).toContain('289');
  });
});

describe("buildAlertCopyPrompt: the price's currency", () => {
  const base = {
    trackerName: 'Made-up kettle',
    oldPrice: 60, newPrice: 41.5,
    reasonKey: 'at_all_time_low' as const,
  };
  const userJson = (p: { user: string }) => JSON.parse(p.user.slice(0, p.user.lastIndexOf('}') + 1));

  it("sends the alert's currency, which beats the signals'", () => {
    const p = buildAlertCopyPrompt({ ...base, signals: { ...sampleSignals, currency: 'EUR' }, currency: 'GBP' });
    expect(userJson(p).currency).toBe('GBP');
  });

  it("falls back to the signals' currency, then to USD", () => {
    expect(userJson(buildAlertCopyPrompt({ ...base, signals: { ...sampleSignals, currency: 'EUR' } })).currency).toBe('EUR');
    expect(userJson(buildAlertCopyPrompt({ ...base, signals: sampleSignals })).currency).toBe('USD');
  });

  it('tells the model to write amounts with that currency\'s sign', () => {
    const p = buildAlertCopyPrompt({ ...base, signals: sampleSignals, currency: 'GBP' });
    expect(JSON.stringify(p.system)).toContain('never write \\"$\\" for a currency other than USD');
  });
});

describe('buildAlertCopyPrompt', () => {
  it('promptName is "alert" and limit is 120 chars', () => {
    const p = buildAlertCopyPrompt({
      trackerName: 'Samsung 990 Pro 4TB',
      oldPrice: 349.99, newPrice: 279,
      signals: sampleSignals, reasonKey: 'at_all_time_low',
    });
    expect(p.promptName).toBe('alert');
    expect(p.maxOutputChars).toBe(120);
  });

  it('keeps the tracker id (for logs only) out of the prompt', () => {
    const p = buildAlertCopyPrompt({
      trackerId: 987654,
      trackerName: 'Samsung 990 Pro 4TB',
      oldPrice: 349.99, newPrice: 279,
      signals: sampleSignals, reasonKey: 'at_all_time_low',
    });
    expect(p.user).not.toContain('987654');
    expect(JSON.stringify(p.system)).not.toContain('987654');
  });

  it('includes price-change context in user block', () => {
    const p = buildAlertCopyPrompt({
      trackerName: 'Samsung 990 Pro 4TB',
      oldPrice: 349.99, newPrice: 279,
      signals: sampleSignals, reasonKey: 'at_all_time_low',
    });
    expect(p.user).toContain('Samsung 990 Pro 4TB');
    expect(p.user).toContain('349.99');
    expect(p.user).toContain('279');
  });

  it('serializes confidence into the cached signals block when provided', () => {
    const p = buildAlertCopyPrompt({
      trackerName: 'Samsung 990 Pro 4TB',
      oldPrice: 349.99, newPrice: 279,
      signals: sampleSignals, reasonKey: 'at_all_time_low',
      confidence: { level: 'HIGH', reasons: ['12-month low', 'typically holds ~5 days'] },
    });
    expect(p.user).toContain('"level": "HIGH"');
    expect(p.user).toContain('12-month low');
    expect(p.user).toContain('typically holds ~5 days');
  });

  it('serializes confidence as null when not provided', () => {
    const p = buildAlertCopyPrompt({
      trackerName: 'Samsung 990 Pro 4TB',
      oldPrice: 349.99, newPrice: 279,
      signals: sampleSignals, reasonKey: 'at_all_time_low',
    });
    expect(p.user).toContain('"confidence": null');
  });
});

const sampleProject: Project = {
  id: 1, user_id: 1, name: 'NAS Build', target_total: 1200,
  status: 'active', created_at: '2026-05-05', updated_at: '2026-05-05',
};
const sampleBasket: BasketState = {
  total: 1149, target_total: 1200, item_count: 8,
  items_with_price: 8, items_below_ceiling: 8, eligible: true, ineligible_reason: null,
};
const sampleMembersBasket: BasketMember[] = [
  { tracker_id: 1, tracker_name: 'Samsung 990 Pro 4TB', last_price: 279, tracker_status: 'active',
    per_item_ceiling: 280, position: 0, ai_verdict_tier: 'BUY', ai_verdict_reason: 'At low.' },
];

describe('buildBasketAlertCopyPrompt', () => {
  it('promptName is "alert" and limit is 120 chars', () => {
    const p = buildBasketAlertCopyPrompt({ project: sampleProject, basket: sampleBasket, members: sampleMembersBasket });
    expect(p.promptName).toBe('alert');
    expect(p.maxOutputChars).toBe(120);
  });

  it('serializes basket savings + project name in user block', () => {
    const p = buildBasketAlertCopyPrompt({ project: sampleProject, basket: sampleBasket, members: sampleMembersBasket });
    expect(p.user).toContain('NAS Build');
    expect(p.user).toContain('1149');
    expect(p.user).toContain('1200');
    expect(p.user).toContain('51');                       // savings
  });

  it('marks the system block as cache-controlled ephemeral', () => {
    const p = buildBasketAlertCopyPrompt({ project: sampleProject, basket: sampleBasket, members: sampleMembersBasket });
    expect(p.system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('system block contains hallucination guard wording', () => {
    const p = buildBasketAlertCopyPrompt({ project: sampleProject, basket: sampleBasket, members: sampleMembersBasket });
    expect(p.system[0].text).toMatch(/only use values present in the signals/i);
  });
});
