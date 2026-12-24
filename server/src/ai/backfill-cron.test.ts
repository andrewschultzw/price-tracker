import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setClientForTesting } from './generators.js';
import {
  runBackfillSweep,
  runSummaryBackfillSweep,
} from './backfill-cron.js';
import { createIntent } from '../db/purchase-intents.js';
import type { ClaudeResponse } from './client.js';
import { runInactivitySweep } from '../inactivity/sweep.js';
import { tellOwnersOfRefusedAddress } from '../notifications/alert-address.js';
import { logger } from '../logger.js';
import { config } from '../config.js';

// The inactivity job has its own tests (inactivity/sweep.test.ts); here, only
// that the nightly sweep runs it, and runs it even when an AI step throws.
vi.mock('../inactivity/sweep.js', () => ({
  runInactivitySweep: vi.fn(async () => ({ reminded: 0, paused: 0, failed: 0 })),
}));
vi.mock('../notifications/alert-address.js', () => ({ tellOwnersOfRefusedAddress: vi.fn(async () => undefined) }));

const mockClient = vi.fn<[unknown], Promise<ClaudeResponse>>();

function seedTrackerWithSummaryAge(name: string, summaryAgeDays: number | null): number {
  const db = getDb();
  db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES (?, 'h', ?)`)
    .run(`${name}@x.com`, name);
  const userId = (db.prepare('SELECT id FROM users WHERE email=?').get(`${name}@x.com`) as { id: number }).id;
  db.prepare(
    `INSERT INTO trackers (name, url, user_id, threshold_price, status, check_interval_minutes, jitter_minutes, last_price)
     VALUES (?, 'https://example.com/p', ?, 100, 'active', 60, 0, 100)`
  ).run(name, userId);
  const trackerId = (db.prepare('SELECT id FROM trackers WHERE name=?').get(name) as { id: number }).id;
  const now = Date.now();
  for (let i = 30; i >= 0; i--) {
    db.prepare(`INSERT INTO price_history (tracker_id, price, scraped_at) VALUES (?, ?, ?)`)
      .run(trackerId, 100 - i * 0.5, new Date(now - i * 86_400_000).toISOString());
  }
  if (summaryAgeDays !== null) {
    db.prepare(`UPDATE trackers SET ai_summary='old', ai_summary_updated_at=? WHERE id=?`)
      .run(Date.now() - summaryAgeDays * 86_400_000, trackerId);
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
  mockClient.mockReset();
  _setClientForTesting(mockClient);
  process.env.AI_ENABLED = 'true';
  process.env.ANTHROPIC_API_KEY = 'test';
});

describe('runSummaryBackfillSweep', () => {
  it('regenerates summaries for trackers older than 7 days', async () => {
    seedTrackerWithSummaryAge('OldA', 10);
    seedTrackerWithSummaryAge('FreshB', 1);
    mockClient.mockResolvedValue({
      text: 'New summary.', inputTokens: 100, outputTokens: 5, cachedTokens: 90, latencyMs: 50,
    });
    const out = await runSummaryBackfillSweep();
    expect(out.attempted).toBe(1);
    expect(mockClient).toHaveBeenCalledTimes(1);
  });

  it('regenerates summaries for trackers with NULL summary timestamp', async () => {
    seedTrackerWithSummaryAge('Never', null);
    mockClient.mockResolvedValue({
      text: 'New summary.', inputTokens: 100, outputTokens: 5, cachedTokens: 90, latencyMs: 50,
    });
    const out = await runSummaryBackfillSweep();
    expect(out.attempted).toBe(1);
  });

  it('respects the per-sweep limit of 50', async () => {
    for (let i = 0; i < 60; i++) seedTrackerWithSummaryAge(`T${i}`, 10);
    mockClient.mockResolvedValue({
      text: 'New summary.', inputTokens: 100, outputTokens: 5, cachedTokens: 90, latencyMs: 50,
    });
    const out = await runSummaryBackfillSweep();
    expect(out.attempted).toBe(50);
  });

  it('returns { attempted: 0 } when AI_ENABLED is false', async () => {
    seedTrackerWithSummaryAge('OldA', 10);
    process.env.AI_ENABLED = 'false';
    const out = await runSummaryBackfillSweep();
    expect(out.attempted).toBe(0);
    expect(mockClient).not.toHaveBeenCalled();
  });
});

describe('runBackfillSweep — expiry sweep', () => {
  it('expires armed intents whose window has elapsed', async () => {
    const db = getDb();
    // Seed a minimal user + tracker for the foreign-key constraint.
    db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('ei@x.com', 'h', 'ei')`).run();
    const userId = (db.prepare(`SELECT id FROM users WHERE email='ei@x.com'`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO trackers (name, url, user_id, threshold_price, check_interval_minutes, jitter_minutes, buy_armed, last_price)
       VALUES ('EI', 'https://amazon.com/dp/B000000001', ?, 100, 60, 0, 1, 79.99)`,
    ).run(userId);
    const trackerId = (db.prepare(`SELECT id FROM trackers WHERE name='EI'`).get() as { id: number }).id;

    // Create an intent already past its expiry window.
    const intent = createIntent({
      tracker_id: trackerId,
      tracker_url_id: null,
      asin: 'B000000001',
      price_at_arm: 79.99,
      threshold_at_arm: 100,
      quantity: 1,
      expires_at: '2000-01-01 00:00:00', // far in the past
    });
    expect(intent.status).toBe('armed');

    // runBackfillSweep runs the expiry sweep as part of the nightly job.
    process.env.AI_ENABLED = 'false'; // don't need real AI for this test
    await runBackfillSweep();

    const updated = db.prepare(`SELECT status FROM purchase_intents WHERE id=?`).get(intent.id) as { status: string };
    expect(updated.status).toBe('expired');
  });

  it('does not expire armed intents that are still within their window', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO users (email, password_hash, display_name) VALUES ('ef@x.com', 'h', 'ef')`).run();
    const userId = (db.prepare(`SELECT id FROM users WHERE email='ef@x.com'`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO trackers (name, url, user_id, threshold_price, check_interval_minutes, jitter_minutes, buy_armed, last_price)
       VALUES ('EF', 'https://amazon.com/dp/B000000002', ?, 100, 60, 0, 1, 79.99)`,
    ).run(userId);
    const trackerId = (db.prepare(`SELECT id FROM trackers WHERE name='EF'`).get() as { id: number }).id;

    const intent = createIntent({
      tracker_id: trackerId,
      tracker_url_id: null,
      asin: 'B000000002',
      price_at_arm: 79.99,
      threshold_at_arm: 100,
      quantity: 1,
      expires_at: '2999-01-01 00:00:00', // far in the future
    });

    process.env.AI_ENABLED = 'false';
    await runBackfillSweep();

    const updated = db.prepare(`SELECT status FROM purchase_intents WHERE id=?`).get(intent.id) as { status: string };
    expect(updated.status).toBe('armed'); // untouched
  });
});

describe('runBackfillSweep: AI calls', () => {
  it('writes stale summaries, and asks for nothing else (advice needs no AI)', async () => {
    const id = seedTrackerWithSummaryAge('StaleSum', 10);
    seedTrackerWithSummaryAge('FreshSum', 1);
    getDb().prepare('UPDATE trackers SET ai_verdict_updated_at = NULL').run();
    mockClient.mockResolvedValue({
      text: 'New text.', inputTokens: 100, outputTokens: 5, cachedTokens: 90, latencyMs: 50,
    });
    expect(await runBackfillSweep()).toEqual({ attempted: 1 });
    expect(mockClient).toHaveBeenCalledTimes(1);
    const row = getDb().prepare('SELECT ai_summary, ai_signals_json FROM trackers WHERE id = ?').get(id) as
      { ai_summary: string; ai_signals_json: string };
    expect(row.ai_summary).toBe('New text.');
    // What the page checks before showing a summary (db/advice.ts).
    expect(JSON.parse(row.ai_signals_json)).toHaveProperty('usual_price');
  });

  it('none when AI_ENABLED is false', async () => {
    seedTrackerWithSummaryAge('StaleSum', 10);
    process.env.AI_ENABLED = 'false';
    expect(await runBackfillSweep()).toEqual({ attempted: 0 });
    expect(mockClient).not.toHaveBeenCalled();
  });
});

describe('runBackfillSweep — refused alert addresses', () => {
  it('looks for them each night, and a failure in it is logged and the sweep still finishes', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.mocked(tellOwnersOfRefusedAddress).mockClear();
    vi.mocked(tellOwnersOfRefusedAddress).mockRejectedValueOnce(new Error('made-up failure'));
    process.env.AI_ENABLED = 'false';
    await expect(runBackfillSweep()).resolves.toEqual({ attempted: 0 });
    expect(tellOwnersOfRefusedAddress).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'nightly_refused_address_check_failed');
    error.mockRestore();
  });
});

describe('runBackfillSweep — inactive accounts', () => {
  it('runs the inactivity job each night', async () => {
    vi.mocked(runInactivitySweep).mockClear();
    await runBackfillSweep();
    expect(runInactivitySweep).toHaveBeenCalledTimes(1);
  });

  it('a failure in it is logged, and the sweep still finishes', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.mocked(runInactivitySweep).mockRejectedValueOnce(new Error('made-up failure'));
    process.env.AI_ENABLED = 'false';
    await expect(runBackfillSweep()).resolves.toEqual({ attempted: 0 });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'nightly_inactivity_sweep_failed');
    error.mockRestore();
  });

  it('still runs when an AI step throws', async () => {
    vi.mocked(runInactivitySweep).mockClear();
    // Make the first AI step (the summary sweep) throw before it does anything.
    const original = config.aiSummaryStalenessDays;
    Object.defineProperty(config, 'aiSummaryStalenessDays', {
      configurable: true, enumerable: true,
      get: () => { throw new Error('made-up AI failure'); },
    });
    try {
      await expect(runBackfillSweep()).rejects.toThrow('made-up AI failure');
    } finally {
      Object.defineProperty(config, 'aiSummaryStalenessDays', {
        configurable: true, enumerable: true, writable: true, value: original,
      });
    }
    expect(runInactivitySweep).toHaveBeenCalledTimes(1);
  });
});
