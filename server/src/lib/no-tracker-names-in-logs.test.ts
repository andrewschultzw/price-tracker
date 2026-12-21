import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../scraper/extractor.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../scraper/extractor.js')>();
  return { ...orig, extractPrice: vi.fn() };
});
// Price and error alerts are faked; the purchase arm runs for real.
vi.mock('../notifications/discord.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../notifications/discord.js')>();
  return {
    ...orig,
    sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
    sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
  };
});
// Email runs for real against a fake mail transport and made-up SMTP settings.
const sendMail = vi.hoisted(() => vi.fn());
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));
vi.mock('../config.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../config.js')>();
  return {
    ...orig,
    config: { ...orig.config, smtpHost: 'smtp.example.test', smtpPort: 465, smtpUser: 'made-up', smtpPass: 'made-up', smtpFrom: 'alerts@example.test' },
    isEmailConfigured: () => true,
  };
});
// ntfy and the generic webhook run for real; only their HTTP request is faked.
vi.mock('../net/egress.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../net/egress.js')>();
  return { ...orig, notifyFetch: vi.fn() };
});

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { createTracker, setSetting, addPriceRecord } from '../db/queries.js';
import { checkTrackerUrl, maybeArmPurchase } from '../scheduler/cron.js';
import { resetEmailTransportForTesting } from '../notifications/email.js';
import { extractPrice } from '../scraper/extractor.js';
import { firePurchaseArm } from '../notifications/purchase-arm.js';
import { generateAlertCopy, _setClientForTesting } from '../ai/generators.js';
import { AIGenerationError } from '../ai/types.js';
import { callClaude } from '../ai/client.js';
import { notifyFetch } from '../net/egress.js';
import { createLogger, logger } from '../logger.js';

// A tracker's name is the user's own label and can hold private notes
// (who it's for, why). Logs carry ids, never the name. Made-up labels only.
const LABEL = 'Made-up Rod (Dad) [truck/termination]';
const PRIVATE = /Dad|truck|termination/;
const URL = 'https://shop.example/products/made-up-rod';

/** Every argument of every log call made while `run` runs, as text. */
async function loggedDuring(run: () => Promise<unknown>): Promise<string> {
  const spies = (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).map(level => vi.spyOn(logger, level));
  try {
    await run();
  } finally {
    // keep the spies until read below
  }
  const text = spies.flatMap(s => s.mock.calls).map(args => JSON.stringify(args)).join('\n');
  spies.forEach(s => s.mockRestore());
  return text;
}

describe('tracker names stay out of the logs', () => {
  let userId: number;

  beforeEach(() => {
    vi.clearAllMocks();
    resetEmailTransportForTesting();
    sendMail.mockReset().mockResolvedValue({ messageId: 'made-up' });
    vi.mocked(notifyFetch).mockReset();
    resetCrypto();
    initSettingsCrypto(randomBytes(32).toString('base64'));
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    _setDbForTesting(db);
    initializeSchema();
    userId = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)`,
    ).run().lastInsertRowid);
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  const sellerOf = (trackerId: number) =>
    (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(trackerId) as { id: number }).id;
  const priced = (price: number) =>
    vi.mocked(extractPrice).mockResolvedValue({ price, currency: 'USD', strategy: 'json-ld', finalUrl: URL, title: null });

  it('a check at or below the target with no channel set up logs ids only', async () => {
    const t = createTracker({ name: LABEL, url: URL, threshold_price: 100, user_id: userId });
    priced(80);
    const text = await loggedDuring(() => checkTrackerUrl(sellerOf(t.id)));
    expect(text).toContain('Checking seller');
    expect(text).toContain('no notification channels are configured');
    expect(text).toContain(`"trackerId":${t.id}`);
    expect(text).not.toMatch(PRIVATE);
  });

  it('an alert held by its cooldown logs ids only', async () => {
    setSetting('discord_webhook_url', 'https://discord.example/api/webhooks/made-up', userId);
    const t = createTracker({ name: LABEL, url: URL, threshold_price: 100, user_id: userId });
    priced(80);
    await checkTrackerUrl(sellerOf(t.id));
    priced(79);
    const text = await loggedDuring(() => checkTrackerUrl(sellerOf(t.id)));
    expect(text).toMatch(/cooldown/i);
    expect(text).not.toMatch(PRIVATE);
  });

  it('a sudden drop held for confirmation logs ids only', async () => {
    // The guard runs where an alert would go out: a channel, and the target met.
    setSetting('discord_webhook_url', 'https://discord.example/api/webhooks/made-up', userId);
    const t = createTracker({ name: LABEL, url: URL, threshold_price: 50, user_id: userId });
    const seller = sellerOf(t.id);
    for (let i = 0; i < 12; i++) addPriceRecord(t.id, 100, 'USD', seller, 'json-ld');
    getDb().prepare("UPDATE tracker_urls SET last_price = 100, availability = 'in_stock' WHERE id = ?").run(seller);
    priced(10);
    const text = await loggedDuring(() => checkTrackerUrl(seller));
    expect(text).toMatch(/confirm/i);
    expect(text).not.toMatch(PRIVATE);
  });

  it('a seller going dormant with no channel set up logs ids only', async () => {
    const t = createTracker({ name: LABEL, url: URL, threshold_price: 100, user_id: userId });
    const seller = sellerOf(t.id);
    getDb().prepare('UPDATE tracker_urls SET consecutive_failures = 2 WHERE id = ?').run(seller);
    vi.mocked(extractPrice).mockRejectedValue(new Error('made-up network failure'));
    const text = await loggedDuring(() => checkTrackerUrl(seller));
    expect(text).toContain('Seller went dormant');
    expect(text).not.toMatch(PRIVATE);
  });

  const ARM_CHANNELS = {
    discord: 'https://discord.example/api/webhooks/made-up',
    ntfy: 'https://ntfy.example/made-up-topic',
    webhook: 'https://hooks.example/made-up',
    email: 'pat@example.test',
  };

  it('a purchase-arm dispatch logs the tracker id, not its name, on every channel', async () => {
    vi.mocked(notifyFetch).mockImplementation(async () => new Response('', { status: 200 }));
    const text = await loggedDuring(() => firePurchaseArm(
      LABEL, 80, 100, 'https://prices.example/buy/made-up', ARM_CHANNELS as never, userId, 42,
    ));
    expect(text).toContain('ntfy purchase-arm sent');
    expect(text).toContain('Generic webhook purchase arm sent');
    expect(text).toContain('Email purchase arm sent');
    expect(text).toContain('"sent":["discord","ntfy","email","webhook"]');
    expect(text.match(/"trackerId":42/g)).toHaveLength(4);
    expect(text).not.toMatch(PRIVATE);
  });

  it('a failed purchase-arm send logs the tracker id, not its name', async () => {
    vi.mocked(notifyFetch).mockImplementation(async () => new Response(`made-up refusal`, { status: 500 }));
    sendMail.mockRejectedValue(new Error('made-up SMTP refusal'));
    const text = await loggedDuring(() => firePurchaseArm(
      LABEL, 80, 100, 'https://prices.example/buy/made-up', ARM_CHANNELS as never, userId, 42,
    ));
    expect(text).toContain('Discord purchase-arm failed');
    expect(text).toContain('ntfy purchase-arm failed');
    expect(text).toContain('Generic webhook purchase arm failed');
    expect(text).toContain('Email purchase arm failed');
    expect(text).toContain('"sent":[]');
    expect(text.match(/"trackerId":42/g)).toHaveLength(5);
    expect(text).not.toMatch(PRIVATE);
  });

  it('a receiver that refuses and echoes the request back: the log has its status and reply length, never the text', async () => {
    const BUY = 'https://prices.example/buy/MadeUpCapabilityT0ken';
    vi.mocked(notifyFetch).mockImplementation(async (_url, init) =>
      new Response(`refused: ${String(init?.body)}`, { status: 400 }));
    const text = await loggedDuring(() => firePurchaseArm(
      LABEL, 80, 100, BUY, { ...ARM_CHANNELS, email: undefined } as never, userId, 42,
    ));
    expect(text).toContain('Discord purchase-arm failed');
    expect(text).toContain('ntfy purchase-arm failed');
    expect(text).toContain('Generic webhook purchase arm failed');
    expect(text.match(/"status":400,"replyLength":\d+/g)).toHaveLength(3); // Discord, ntfy, webhook
    expect(text).not.toMatch(PRIVATE);
    expect(text).not.toContain('MadeUpCapabilityT0ken');
    expect(text).not.toContain('refused:');
  });

  it("Discord's refusal: its own error code is logged, never its message or the fields it echoes", async () => {
    vi.mocked(notifyFetch).mockImplementation(async () => new Response(JSON.stringify({
      message: `Invalid Form Body: ${LABEL}`, code: 50035, errors: { embeds: { 0: { title: { _errors: [{ message: LABEL }] } } } },
    }), { status: 400 }));
    const text = await loggedDuring(() => firePurchaseArm(
      LABEL, 80, 100, 'https://prices.example/buy/made-up', { discord: ARM_CHANNELS.discord } as never, userId, 42,
    ));
    expect(text).toMatch(/"status":400,"replyLength":\d+,"discordCode":50035,"trackerId":42/);
    expect(text).not.toMatch(PRIVATE);
    expect(text).not.toContain('Invalid Form Body');
  });

  it("a refusal that isn't Discord's JSON (a proxy's page, a code that isn't a number) logs no code", async () => {
    for (const body of ['<html>made-up gateway page</html>', JSON.stringify({ code: 'made-up text code' })]) {
      vi.mocked(notifyFetch).mockImplementation(async () => new Response(body, { status: 502 }));
      const text = await loggedDuring(() => firePurchaseArm(
        LABEL, 80, 100, 'https://prices.example/buy/made-up', { discord: ARM_CHANNELS.discord } as never, userId, 42,
      ));
      expect(text).toContain('Discord purchase-arm failed');
      expect(text).not.toContain('discordCode');
      expect(text).not.toContain('made-up');
    }
  });

  it("a webhook price alert a receiver refuses logs its status and reply length, not the echoed name", async () => {
    const { sendGenericPriceAlert } = await import('../notifications/webhook.js');
    vi.mocked(notifyFetch).mockImplementation(async (_url, init) =>
      new Response(`refused: ${String(init?.body)}`, { status: 422 }));
    const t = createTracker({ name: LABEL, url: URL, threshold_price: 100, user_id: userId });
    const text = await loggedDuring(() => sendGenericPriceAlert(t, 80, 'https://hooks.example/made-up'));
    expect(text).toContain('Generic webhook price alert failed');
    expect(text).toMatch(/"status":422,"replyLength":\d+/);
    expect(text).not.toMatch(PRIVATE);
    expect(text).not.toContain('refused:');
  });

  it('a purchase-arm request that throws, or a bad ntfy URL, logs the tracker id, not its name', async () => {
    vi.mocked(notifyFetch).mockRejectedValue(new Error('made-up connection reset'));
    const text = await loggedDuring(() => firePurchaseArm(
      LABEL, 80, 100, 'https://prices.example/buy/made-up',
      { ...ARM_CHANNELS, ntfy: 'not a url', email: undefined } as never, userId, 42,
    ));
    expect(text).toContain('Discord purchase-arm request failed');
    expect(text).toContain('Generic webhook purchase arm request failed');
    expect(text).toContain('Invalid ntfy URL for purchase-arm');
    expect(text.match(/"trackerId":42/g)).toHaveLength(4);
    expect(text).not.toMatch(PRIVATE);
  });

  it('cron arms a purchase under the tracker id, not the user id, and logs no name', async () => {
    // A first tracker so the armed tracker's id differs from its user's id.
    createTracker({ name: 'Made-up filler', url: 'https://shop.example/filler', user_id: userId });
    const amazon = 'https://www.amazon.com/dp/B0MADEUP01';
    const t = createTracker({ name: LABEL, url: amazon, threshold_price: 100, user_id: userId });
    getDb().prepare('UPDATE trackers SET buy_armed = 1, buy_quantity = 1 WHERE id = ?').run(t.id);
    expect(t.id).not.toBe(userId);
    const seller = getDb().prepare('SELECT * FROM tracker_urls WHERE id = ?').get(sellerOf(t.id)) as never;
    vi.mocked(notifyFetch).mockImplementation(async () => new Response('', { status: 200 }));
    const text = await loggedDuring(() => maybeArmPurchase(t.id, 80, seller, { discord: ARM_CHANNELS.discord } as never));
    expect(text).toContain(`"trackerId":${t.id},"userId":${userId},"sent":["discord"]`);
    expect(text).not.toMatch(PRIVATE);
  });

  it('a skipped AI alert copy logs no name', async () => {
    _setClientForTesting(async () => { throw new AIGenerationError('refusal', 'made-up refusal'); });
    try {
      const text = await loggedDuring(() => generateAlertCopy({
        trackerId: 42, trackerName: LABEL, oldPrice: 100, newPrice: 80, signals: {} as never, reasonKey: 'at_all_time_low',
      }));
      expect(text).toContain('ai_alert_copy_skip');
      expect(text).toContain('"trackerId":42');
      expect(text).not.toMatch(PRIVATE);
    } finally {
      _setClientForTesting(callClaude);
    }
  });

  it('an unexpected AI alert copy error logs the tracker id, not the name', async () => {
    _setClientForTesting(async () => { throw new Error('made-up crash'); });
    try {
      const text = await loggedDuring(() => generateAlertCopy({
        trackerId: 42, trackerName: LABEL, oldPrice: 100, newPrice: 80, signals: {} as never, reasonKey: 'at_all_time_low',
      }));
      expect(text).toContain('ai_alert_copy_unexpected');
      expect(text).toContain('"trackerId":42');
      expect(text).not.toMatch(PRIVATE);
    } finally {
      _setClientForTesting(callClaude);
    }
  });

  it('the logger itself drops a top-level trackerName field', () => {
    const lines: string[] = [];
    const log = createLogger({ write: (line: string) => { lines.push(line); } });
    log.info({ trackerId: 7, trackerName: LABEL }, 'made-up line');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"trackerId":7');
    expect(lines[0]).not.toMatch(PRIVATE);
    expect(lines[0]).not.toContain('trackerName');
  });
});
