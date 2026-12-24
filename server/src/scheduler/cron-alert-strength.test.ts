import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true), sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/ntfy.js', () => ({
  sendNtfyPriceAlert: vi.fn().mockResolvedValue(true), sendNtfyErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/webhook.js', () => ({
  sendGenericPriceAlert: vi.fn().mockResolvedValue(true), sendGenericErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/web-push.js', () => ({ sendWebPushPriceAlert: vi.fn().mockResolvedValue(true) }));
vi.mock('../notifications/email.js', () => ({ sendEmailErrorAlert: vi.fn().mockResolvedValue(true) }));
vi.mock('../notifications/email-outbox.js', () => ({
  enqueueEmailAlert: vi.fn().mockReturnValue(true),
  flushEmailOutbox: vi.fn().mockResolvedValue(undefined),
  recoverEmailOutbox: vi.fn().mockResolvedValue(undefined),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, setSetting } from '../db/queries.js';
import { checkTrackerUrl } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { sendDiscordPriceAlert } from '../notifications/discord.js';
import { sendNtfyPriceAlert } from '../notifications/ntfy.js';
import { sendGenericPriceAlert } from '../notifications/webhook.js';
import { sendWebPushPriceAlert } from '../notifications/web-push.js';
import { enqueueEmailAlert } from '../notifications/email-outbox.js';

/**
 * Advice decides the words of an alert, never whether it is sent. The
 * `sent`, `level` and `reasons` below were recorded by running this file on
 * the code before the advice changed (main at 6155d33), so a change here is a
 * change in which alerts people get: tasks/todo.md has that as an open choice.
 */

const DAY_MS = 86_400_000;
const URL = 'https://shop.example/kettle';

/** Discord: any strength. ntfy: GOOD DEAL up. Webhook: any. Email: STRONG BUY only. Push: GOOD DEAL up. */
const ALL = ['discord', 'ntfy', 'webhook', 'email', 'push'];
const UP_TO_MEDIUM = ['discord', 'ntfy', 'webhook', 'push'];
const LOW_ONLY = ['discord', 'webhook'];

interface Pattern {
  name: string;
  at: (daysAgo: number) => number;
  days?: number;
  sent: string[];
  level: string;
  reasons: string[];
  /** Whether people see the badge and reasons: only at a good price. */
  badge: boolean;
}

const PATTERNS: Pattern[] = [
  { name: 'never moved', at: () => 45, sent: UP_TO_MEDIUM, level: 'MEDIUM', reasons: ['all-time low', 'top 10% lowest in dataset'], badge: false },
  { name: 'back to usual after a sale', at: ago => (ago <= 30 && ago > 20 ? 75 : 100), sent: UP_TO_MEDIUM, level: 'MEDIUM', reasons: ['typically holds ~9 days'], badge: false },
  { name: 'raised 40 days ago', at: ago => (ago < 40 ? 200 : 150), sent: LOW_ONLY, level: 'LOW', reasons: ['30-day low', 'typically holds ~49 days'], badge: false },
  { name: 'real drop', at: ago => (ago < 1 ? 55 : 80), sent: ALL, level: 'HIGH', reasons: ['all-time low', 'first time at this price'], badge: true },
  { name: 'a lower price that stayed for months', at: ago => (ago < 50 ? 55 : 80), sent: UP_TO_MEDIUM, level: 'MEDIUM', reasons: ['all-time low', 'top 10% lowest in dataset'], badge: false },
  { name: 'slow decline', at: ago => 70 + ago / 4, sent: ALL, level: 'HIGH', reasons: ['all-time low', 'first time at this price'], badge: true },
  { name: 'short history', at: ago => (ago < 1 ? 55 : 80), days: 8, sent: ALL, level: 'HIGH', reasons: ['all-time low', 'first time at this price'], badge: false },
  { name: 'cents of noise', at: ago => 19.95 + (ago % 9) / 100, sent: UP_TO_MEDIUM, level: 'MEDIUM', reasons: ['all-time low', 'top 10% lowest in dataset'], badge: false },
];

const calls = () => ({
  discord: vi.mocked(sendDiscordPriceAlert).mock.calls,
  ntfy: vi.mocked(sendNtfyPriceAlert).mock.calls,
  webhook: vi.mocked(sendGenericPriceAlert).mock.calls,
  email: vi.mocked(enqueueEmailAlert).mock.calls,
  push: vi.mocked(sendWebPushPriceAlert).mock.calls,
});

async function checkAtTarget(p: Pattern) {
  const db = getDb();
  const userId = Number(db.prepare(
    "INSERT INTO users (email, password_hash, display_name) VALUES ('dana@example.com', 'h', 'Dana')",
  ).run().lastInsertRowid);
  setSetting('discord_webhook_url', 'https://discord.example/hook', userId);
  setSetting('ntfy_url', 'https://ntfy.example/topic', userId);
  setSetting('ntfy_min_confidence', 'MEDIUM', userId);
  setSetting('generic_webhook_url', 'https://hook.example/in', userId);
  setSetting('email_recipient', 'dana@example.com', userId);
  setSetting('email_min_confidence', 'HIGH', userId);
  getDb().prepare("INSERT INTO web_push_subscriptions (user_id, endpoint, p256dh_key, auth_key) VALUES (?, 'https://push.example/1', 'k', 'a')").run(userId);
  setSetting('web_push_min_confidence', 'MEDIUM', userId);

  const price = p.at(0);
  const tracker = createTracker({ name: 'Made-up kettle', url: URL, threshold_price: price, user_id: userId });
  const seller = db.prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number };
  const insert = db.prepare('INSERT INTO price_history (tracker_id, tracker_url_id, price, scraped_at) VALUES (?, ?, ?, ?)');
  for (let ago = (p.days ?? 90) - 1; ago >= 1; ago--) {
    insert.run(tracker.id, seller.id, p.at(ago), new Date(Date.now() - ago * DAY_MS).toISOString().slice(0, 19).replace('T', ' '));
  }
  vi.mocked(extractPrice).mockResolvedValue({ price, currency: 'USD', strategy: 'json-ld', finalUrl: URL } as never);
  await checkTrackerUrl(seller.id);
}

describe('alert strength, by price pattern', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AI_ENABLED', 'false');
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    _setDbForTesting(null);
    resetCrypto();
  });

  it.each(PATTERNS)("$name: the same channels send, with the webhook's same confidence", async p => {
    await checkAtTarget(p);
    const c = calls();
    expect(Object.entries(c).filter(([, sent]) => sent.length > 0).map(([name]) => name)).toEqual(p.sent);
    expect(c.webhook[0][4]).toEqual({ level: p.level, reasons: p.reasons });
  });

  it.each(PATTERNS)('$name: people see a badge only at a good price', async p => {
    await checkAtTarget(p);
    const c = calls();
    const shown = p.badge ? { level: p.level, reasons: p.reasons } : null;
    expect(c.discord[0][4]).toEqual(shown);
    if (c.ntfy.length > 0) expect(c.ntfy[0][5]).toEqual(shown);
    if (c.push.length > 0) expect(c.push[0][4]).toEqual(shown);
    if (c.email.length > 0) expect(c.email[0][0].confidence).toEqual(shown);
  });
});
