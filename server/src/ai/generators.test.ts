import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  generateSummaryForTracker,
  generateAlertCopy,
  computeSignalsAndVerdictForTracker,
  _setClientForTesting,
} from './generators.js';
import type { ClaudeResponse } from './client.js';
import { AIGenerationError } from './types.js';

const mockCall = vi.fn();

function seedTrackerWithHistory(): number {
  const db = getDb();
  db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('test@x.com', 'h', 'Test')`).run();
  const userId = (db.prepare('SELECT id FROM users WHERE email=?').get('test@x.com') as { id: number }).id;
  db.prepare(
    `INSERT INTO trackers (name, url, user_id, threshold_price, status, check_interval_minutes, jitter_minutes, last_price)
     VALUES ('Test', 'https://example.com/p', ?, 100, 'active', 60, 0, 100)`
  ).run(userId);
  const trackerId = (db.prepare('SELECT id FROM trackers WHERE name=?').get('Test') as { id: number }).id;
  const now = Date.now();
  for (let i = 30; i >= 0; i--) {
    db.prepare(`INSERT INTO price_history (tracker_id, price, scraped_at) VALUES (?, ?, ?)`)
      .run(trackerId, 100 - i * 0.5, new Date(now - i * 86_400_000).toISOString());
  }
  return trackerId;
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  mockCall.mockReset();
  _setClientForTesting(mockCall);
});
afterEach(() => _setDbForTesting(null));

describe("signals carry the tracker's store's currency", () => {
  it('a pound tracker: the signals, and so the summary prompt, say GBP', async () => {
    const id = seedTrackerWithHistory();
    getDb().prepare('UPDATE trackers SET url = ? WHERE id = ?').run('https://www.amazon.co.uk/dp/B0MADEUP01', id);
    getDb().prepare("UPDATE price_history SET currency = 'GBP' WHERE tracker_id = ?").run(id);
    expect((await computeSignalsAndVerdictForTracker(id, { price: 100, currency: 'USD' }))!.signals.currency).toBe('GBP');

    mockCall.mockResolvedValueOnce({ text: 'At the low.', inputTokens: 1, outputTokens: 1, cachedTokens: 0, latencyMs: 1 });
    await generateSummaryForTracker(id);
    expect(mockCall.mock.calls[0][0].user).toContain('"currency": "GBP"');
  });

  it('a share link goes by its resolved key; a US store is USD', async () => {
    const id = seedTrackerWithHistory();
    expect((await computeSignalsAndVerdictForTracker(id, { price: 100, currency: 'USD' }))!.signals.currency).toBe('USD');
    getDb().prepare('UPDATE trackers SET url = ?, normalized_url = ? WHERE id = ?')
      .run('https://amzn.eu/d/madeup1', 'amazon.de/dp/B0MADEUP02', id);
    getDb().prepare("UPDATE price_history SET currency = 'EUR' WHERE tracker_id = ?").run(id);
    expect((await computeSignalsAndVerdictForTracker(id, { price: 100, currency: 'USD' }))!.signals.currency).toBe('EUR');
  });
});

describe('computeSignalsAndVerdictForTracker', () => {
  it("judges the alert's own price, and carries the usual price in the signals", async () => {
    const id = seedTrackerWithHistory(); // 31 days, $85 up to $100; the middle is $92.50
    const at = async (price: number) => (await computeSignalsAndVerdictForTracker(id, { price, currency: 'USD' }))!;
    expect((await at(80)).verdict).toMatchObject({ tier: 'BUY', usualPrice: 92.5 });
    expect((await at(100)).verdict).toMatchObject({ tier: 'WAIT' });
    expect((await at(80)).signals.usual_price).toBe(92.5);
    expect((await at(80)).signals).toEqual((await at(100)).signals);
  });

  it("gives no verdict on a price in another currency than the tracker's", async () => {
    const id = seedTrackerWithHistory();
    expect((await computeSignalsAndVerdictForTracker(id, { price: 80, currency: 'GBP' }))!.verdict).toBeNull();
  });
});

describe('generateSummaryForTracker', () => {
  it('stores the summary with the signals it was written from', async () => {
    const id = seedTrackerWithHistory();
    getDb().prepare('UPDATE trackers SET ai_failure_count = 2 WHERE id = ?').run(id);
    mockCall.mockResolvedValueOnce({ text: 'Rose from $85.', inputTokens: 1, outputTokens: 1, cachedTokens: 0, latencyMs: 1 });
    await generateSummaryForTracker(id);
    const t = getDb().prepare('SELECT * FROM trackers WHERE id=?').get(id) as Record<string, string | number>;
    expect(t).toMatchObject({ ai_summary: 'Rose from $85.', ai_failure_count: 0 });
    expect(JSON.parse(t.ai_signals_json as string).usual_price).toBe(92.5);
  });

  it('on an error, counts it and keeps the summary it had', async () => {
    const id = seedTrackerWithHistory();
    getDb().prepare("UPDATE trackers SET ai_summary = 'old' WHERE id = ?").run(id);
    mockCall.mockRejectedValueOnce(new AIGenerationError('rate_limit', '429'));
    await generateSummaryForTracker(id);
    expect(getDb().prepare('SELECT ai_summary, ai_failure_count FROM trackers WHERE id=?').get(id))
      .toEqual({ ai_summary: 'old', ai_failure_count: 1 });
  });

  it('asks for nothing with too few prices', async () => {
    const id = seedTrackerWithHistory();
    getDb().prepare('DELETE FROM price_history WHERE id > 1').run();
    await generateSummaryForTracker(id);
    expect(mockCall).not.toHaveBeenCalled();
  });
});

describe('generateAlertCopy', () => {
  it('returns the trimmed text', async () => {
    const resp: ClaudeResponse = { text: '  9-month low.  ', inputTokens: 100, outputTokens: 5, cachedTokens: 90, latencyMs: 30 };
    mockCall.mockResolvedValueOnce(resp);
    const out = await generateAlertCopy({
      trackerId: 1, trackerName: 'X', oldPrice: 100, newPrice: 80,
      signals: {} as never, verdict: null,
    });
    expect(out).toBe('9-month low.');
  });

  it('returns null on AIGenerationError', async () => {
    mockCall.mockRejectedValueOnce(new AIGenerationError('rate_limit', '429'));
    const out = await generateAlertCopy({
      trackerId: 1, trackerName: 'X', oldPrice: 100, newPrice: 80,
      signals: {} as never, verdict: null,
    });
    expect(out).toBeNull();
  });
});
