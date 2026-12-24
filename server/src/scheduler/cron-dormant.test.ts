import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

// Mock scraper + notification senders before the modules that import them load.
vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn(),
}));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/ntfy.js', () => ({
  sendNtfyPriceAlert: vi.fn().mockResolvedValue(true),
  sendNtfyErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/webhook.js', () => ({
  sendGenericPriceAlert: vi.fn().mockResolvedValue(true),
  sendGenericErrorAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('../notifications/email.js', () => ({
  sendEmailPriceAlert: vi.fn().mockResolvedValue(true),
  sendEmailErrorAlert: vi.fn().mockResolvedValue(true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  addTrackerUrl,
  createTracker,
  setSetting,
  getTrackerUrlById,
  getTrackerById,
  getDueTrackerUrls,
  updateTracker,
  updateTrackerUrl,
} from '../db/queries.js';
import { config } from '../config.js';
import { checkTrackerUrl, enqueueSellerCheck, nextDormantState } from './cron.js';
import { extractPrice } from '../scraper/extractor.js';
import { ScrapeError } from '../scraper/retry.js';
import { sendDiscordErrorAlert, sendDiscordPriceAlert } from '../notifications/discord.js';

const DAY_MS = 86_400_000;

function seedTestUser(): number {
  return Number(
    getDb()
      .prepare(
        `INSERT INTO users (email, password_hash, display_name, role, is_active)
         VALUES ('t@example.com', 'h', 'T', 'user', 1)`,
      )
      .run().lastInsertRowid,
  );
}

function seedFlakySeller(): { sellerId: number; trackerId: number } {
  const userId = seedTestUser();
  // A configured channel so error alerts would fire if they were going to.
  setSetting('discord_webhook_url', 'https://discord.com/api/webhooks/fake', userId);
  const tracker = createTracker({
    name: 'Flaky',
    url: 'https://example.com/item',
    threshold_price: 100,
    user_id: userId,
  });
  const seller = getDb()
    .prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?')
    .get(tracker.id) as { id: number };
  return { sellerId: seller.id, trackerId: tracker.id };
}

/** Milliseconds from now until a stored 'YYYY-MM-DD HH:MM:SS' UTC time. */
function msUntil(sqlTime: string | null): number {
  expect(sqlTime).not.toBeNull();
  return new Date(sqlTime!.replace(' ', 'T') + 'Z').getTime() - Date.now();
}

function expectAboutDays(sqlTime: string | null, days: number): void {
  const ms = msUntil(sqlTime);
  expect(ms).toBeGreaterThan(days * DAY_MS - 60_000);
  expect(ms).toBeLessThanOrEqual(days * DAY_MS + 1_000);
}

const noPrice = (): ScrapeError =>
  new ScrapeError('Could not extract price from https://example.com/item', false, undefined, false, 'no_price');

async function failUntilDormant(sellerId: number): Promise<void> {
  for (let i = 0; i < config.maxConsecutiveFailures; i++) {
    await checkTrackerUrl(sellerId);
  }
}

describe('dormant backoff on repeated scrape failures', () => {
  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    vi.clearAllMocks();
    vi.mocked(extractPrice).mockRejectedValue(noPrice());
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  it('goes dormant at maxConsecutiveFailures, retry in 1 day, and alerts exactly once', async () => {
    const { sellerId, trackerId } = seedFlakySeller();
    await failUntilDormant(sellerId);

    const after = getTrackerUrlById(sellerId)!;
    expect(after.status).toBe('dormant');
    expect(after.dormant_step).toBe(1);
    expectAboutDays(after.next_retry_at, 1);
    expect(after.consecutive_failures).toBe(config.maxConsecutiveFailures);
    expect(after.failure_kind).toBe('no_price');
    // The only seller is dormant, so the tracker rolls up to 'error' (not
    // 'paused', which is reserved for Andy's manual pause).
    expect(getTrackerById(trackerId)!.status).toBe('error');
    expect(vi.mocked(sendDiscordErrorAlert)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDiscordErrorAlert).mock.calls[0][1]).toBe(
      "We can't find a price on this page. Check that the link opens the product. We'll look again in a day. Open the item in Price Tracker to see more.");
  });

  it('stays on the normal schedule and does not alert before the threshold', async () => {
    const { sellerId } = seedFlakySeller();
    for (let i = 0; i < config.maxConsecutiveFailures - 1; i++) {
      await checkTrackerUrl(sellerId);
    }
    const s = getTrackerUrlById(sellerId)!;
    expect(s.status).toBe('active');
    expect(s.next_retry_at).toBeNull();
    expect(s.failure_kind).toBe('no_price');
    expect(vi.mocked(sendDiscordErrorAlert)).not.toHaveBeenCalled();
  });

  it('backs off 1 → 3 → 7 days on failed scheduled retries, then stays at 7', async () => {
    const { sellerId } = seedFlakySeller();
    await failUntilDormant(sellerId);
    expectAboutDays(getTrackerUrlById(sellerId)!.next_retry_at, 1);

    await checkTrackerUrl(sellerId); // scheduled retry fails
    expect(getTrackerUrlById(sellerId)!.dormant_step).toBe(2);
    expectAboutDays(getTrackerUrlById(sellerId)!.next_retry_at, 3);

    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!.dormant_step).toBe(3);
    expectAboutDays(getTrackerUrlById(sellerId)!.next_retry_at, 7);

    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!.dormant_step).toBe(3);
    expectAboutDays(getTrackerUrlById(sellerId)!.next_retry_at, 7);

    // Retries while dormant are silent: still only the one transition alert.
    expect(vi.mocked(sendDiscordErrorAlert)).toHaveBeenCalledTimes(1);
  });

  it('a failed manual Check Now on a dormant seller leaves the backoff alone', async () => {
    const { sellerId } = seedFlakySeller();
    await failUntilDormant(sellerId);
    const before = getTrackerUrlById(sellerId)!;

    await checkTrackerUrl(sellerId, true);
    await checkTrackerUrl(sellerId, true);

    expect(getTrackerUrlById(sellerId)).toEqual(before);
    expect(vi.mocked(sendDiscordErrorAlert)).toHaveBeenCalledTimes(1);
  });

  const gone = () => new ScrapeError('HTTP 404 from u', false, 404, false, 'listing_gone');
  const refused = () => new ScrapeError('HTTP 403 from u', false, 403, true, 'blocked');

  it.each([['no price', noPrice], ['a page that is gone', gone], ['a store that turns us away', refused]])(
    'failed checks by hand on a working store count for nothing: %s', async (_, failure) => {
      const { sellerId, trackerId } = seedFlakySeller();
      updateTrackerUrl(sellerId, { last_checked_at: '2026-01-02 14:00:00' });
      vi.mocked(extractPrice).mockImplementation(async () => { throw failure(); });
      for (let i = 0; i < config.maxConsecutiveFailures + 1; i++) {
        expect(await checkTrackerUrl(sellerId, true)).toBe('failed');
      }
      expect(getTrackerUrlById(sellerId)).toMatchObject({
        status: 'active', consecutive_failures: 0, failure_kind: null, next_retry_at: null,
        last_checked_at: '2026-01-02 14:00:00', last_error: "The last check you asked for didn't work.",
      });
      expect(getTrackerById(trackerId)!.status).toBe('active');
      expect(vi.mocked(sendDiscordErrorAlert)).not.toHaveBeenCalled();
    });

  it('failed checks by hand leave a store that already failed as it was, and the scheduled ones still count', async () => {
    const { sellerId } = seedFlakySeller();
    for (let i = 0; i < config.maxConsecutiveFailures - 1; i++) await checkTrackerUrl(sellerId);
    const before = getTrackerUrlById(sellerId);
    vi.mocked(extractPrice).mockRejectedValueOnce(gone()).mockRejectedValueOnce(refused());
    await checkTrackerUrl(sellerId, true);
    await checkTrackerUrl(sellerId, true);
    expect(getTrackerUrlById(sellerId)).toEqual(before);
    expect(vi.mocked(sendDiscordErrorAlert)).not.toHaveBeenCalled();

    expect(await checkTrackerUrl(sellerId)).toBe('failed');
    expect(getTrackerUrlById(sellerId)!.status).toBe('dormant');
    expect(vi.mocked(sendDiscordErrorAlert)).toHaveBeenCalledTimes(1);
  });

  it('a check by hand that works clears the problem', async () => {
    const { sellerId, trackerId } = seedFlakySeller();
    await failUntilDormant(sellerId);
    vi.mocked(extractPrice).mockResolvedValue({
      price: 120, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://example.com/item', title: null,
    });
    expect(await checkTrackerUrl(sellerId, true)).toBe('read');
    expect(getTrackerUrlById(sellerId)).toMatchObject({
      status: 'active', consecutive_failures: 0, dormant_step: 0, next_retry_at: null, failure_kind: null, last_error: null,
    });
    expect(getTrackerById(trackerId)!.status).toBe('active');
  });

  it('a check by hand that reads the price has worked, even if recording its alert fails', async () => {
    const { sellerId } = seedFlakySeller();
    getDb().exec("CREATE TRIGGER no_alerts BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'made-up failure'); END");
    vi.mocked(extractPrice).mockResolvedValue({
      price: 90, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://example.com/item', title: null,
    });
    expect(await checkTrackerUrl(sellerId, true)).toBe('read');
    expect(vi.mocked(sendDiscordPriceAlert)).toHaveBeenCalledTimes(1);
    expect(getTrackerUrlById(sellerId)).toMatchObject({ last_price: 90, last_error: null, consecutive_failures: 0 });
  });

  it('the item says a check by hand failed only if it did at every store, until the next good read', async () => {
    const { sellerId, trackerId } = seedFlakySeller();
    const other = addTrackerUrl(trackerId, 'https://shop.example/item').id;
    const note = "The last check you asked for didn't work.";
    await checkTrackerUrl(sellerId, true);
    expect(getTrackerUrlById(sellerId)!.last_error).toBe(note);
    expect(getTrackerById(trackerId)!.last_error).toBeNull();
    await checkTrackerUrl(other, true);
    expect(getTrackerById(trackerId)!.last_error).toBe(note);
    vi.mocked(extractPrice).mockResolvedValue({
      price: 120, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://example.com/item', title: null,
    });
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!.last_error).toBeNull();
    expect(getTrackerById(trackerId)!.last_error).toBeNull();
  });

  it("the check that comes with adding a store counts, as the store's first", async () => {
    const { sellerId } = seedFlakySeller();
    await enqueueSellerCheck(sellerId, true, { counts: true });
    expect(getTrackerUrlById(sellerId)).toMatchObject({ consecutive_failures: 1, failure_kind: 'no_price' });
  });

  it('a check by hand that joins a scheduled one already running is that scheduled one', async () => {
    const { sellerId } = seedFlakySeller();
    const scheduled = enqueueSellerCheck(sellerId);
    expect(await enqueueSellerCheck(sellerId, true)).toBe('failed');
    await scheduled;
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);
    expect(getTrackerUrlById(sellerId)!.consecutive_failures).toBe(1);
  });

  it('a scheduled check that joins one by hand is not counted, and the store stays due', async () => {
    const { sellerId } = seedFlakySeller();
    const byHand = enqueueSellerCheck(sellerId, true);
    await enqueueSellerCheck(sellerId);
    await byHand;
    expect(vi.mocked(extractPrice)).toHaveBeenCalledTimes(1);
    expect(getTrackerUrlById(sellerId)!.consecutive_failures).toBe(0);
    expect(getDueTrackerUrls().map(s => s.id)).toContain(sellerId);
    // So the next tick's check is a scheduled one, and counts.
    await enqueueSellerCheck(sellerId);
    expect(getTrackerUrlById(sellerId)!.consecutive_failures).toBe(1);
  });

  it('a success returns a dormant seller to active and resets the backoff', async () => {
    const { sellerId, trackerId } = seedFlakySeller();
    await failUntilDormant(sellerId);
    await checkTrackerUrl(sellerId); // step 2

    vi.mocked(extractPrice).mockResolvedValue({
      price: 120, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://example.com/item', title: null,
    });
    await checkTrackerUrl(sellerId);

    const s = getTrackerUrlById(sellerId)!;
    expect(s.status).toBe('active');
    expect(s.dormant_step).toBe(0);
    expect(s.next_retry_at).toBeNull();
    expect(s.failure_kind).toBeNull();
    expect(s.consecutive_failures).toBe(0);
    expect(getTrackerById(trackerId)!.status).toBe('active');

    // And a later failure run starts from step 1 again.
    vi.mocked(extractPrice).mockRejectedValue(noPrice());
    await failUntilDormant(sellerId);
    expect(getTrackerUrlById(sellerId)!.dormant_step).toBe(1);
    expectAboutDays(getTrackerUrlById(sellerId)!.next_retry_at, 1);
  });

  it('listing_gone (404) skips the fast retries and goes dormant on the first failure', async () => {
    const { sellerId } = seedFlakySeller();
    vi.mocked(extractPrice).mockRejectedValue(
      new ScrapeError('HTTP 404 from https://example.com/item', false, 404, false, 'listing_gone'),
    );
    await checkTrackerUrl(sellerId);

    const s = getTrackerUrlById(sellerId)!;
    expect(s.status).toBe('dormant');
    expect(s.failure_kind).toBe('listing_gone');
    expect(s.consecutive_failures).toBe(1);
    expectAboutDays(s.next_retry_at, 1);
    expect(vi.mocked(sendDiscordErrorAlert)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendDiscordErrorAlert).mock.calls[0][1]).toContain('This page is gone from the store.');
    expect(vi.mocked(sendDiscordErrorAlert).mock.calls[0][3]).toMatch(/^https:.+\/tracker\/\d+$/);
  });

  it('a paused item checked by hand: no alert, and one once it is resumed and still fails', async () => {
    const { sellerId, trackerId } = seedFlakySeller();
    updateTracker(trackerId, { status: 'paused' });
    for (let i = 0; i < 4; i++) await checkTrackerUrl(sellerId, true);
    expect(vi.mocked(sendDiscordErrorAlert)).not.toHaveBeenCalled();
    updateTracker(trackerId, { status: 'active' });
    for (let i = 0; i < 3; i++) await checkTrackerUrl(sellerId);
    expect(vi.mocked(sendDiscordErrorAlert)).toHaveBeenCalledTimes(1);
  });

  it.each(['trackers', 'tracker_urls'])('sends no problem alert for what was deleted from %s while its page loads', async table => {
    const { sellerId, trackerId } = seedFlakySeller();
    vi.mocked(extractPrice).mockImplementation(async () => {
      getDb().prepare(`DELETE FROM ${table} WHERE id = ?`).run(table === 'trackers' ? trackerId : sellerId);
      throw new ScrapeError('HTTP 404 from u', false, 404, false, 'listing_gone');
    });
    await checkTrackerUrl(sellerId);
    expect(vi.mocked(sendDiscordErrorAlert)).not.toHaveBeenCalled();
  });

  it.each(['paused', 'purchased'])('sends no problem alert for an item that is %s by the time the check fails', async status => {
    const { sellerId, trackerId } = seedFlakySeller();
    vi.mocked(extractPrice).mockImplementation(async () => {
      updateTracker(trackerId, { status }); // while the page loads
      throw new ScrapeError('HTTP 404 from u', false, 404, false, 'listing_gone');
    });
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!).toMatchObject({ status: 'active', consecutive_failures: 1 });
    expect(vi.mocked(sendDiscordErrorAlert)).not.toHaveBeenCalled();
  });

  it.each([
    ['listing_gone', new ScrapeError('HTTP 410 from u', false, 410)],
    ['captcha', new ScrapeError('Bot check / captcha page detected for u', true, undefined, false, 'captcha')],
    ['blocked', new ScrapeError('HTTP 403 from u', false, 403)],
    ['no_price', new Error('Could not extract price from u')],
    ['timeout', new ScrapeError('Scrape of u exceeded 60000ms hard timeout', true, undefined, false, 'timeout')],
    ['network', new ScrapeError('Failed to load u: net::ERR_NAME_NOT_RESOLVED', true, undefined, false, 'network')],
  ])('records failure_kind %s', async (kind, err) => {
    const { sellerId } = seedFlakySeller();
    vi.mocked(extractPrice).mockRejectedValue(err);
    await checkTrackerUrl(sellerId);
    expect(getTrackerUrlById(sellerId)!.failure_kind).toBe(kind);
  });

  it('a retailer WAF block records failure_kind blocked and status blocked', async () => {
    const { sellerId } = seedFlakySeller();
    vi.mocked(extractPrice).mockRejectedValue(
      new ScrapeError('Retailer WAF blocked request (HTTP 403)', false, 403, true, 'blocked'),
    );
    await checkTrackerUrl(sellerId);
    const s = getTrackerUrlById(sellerId)!;
    expect(s.status).toBe('blocked');
    expect(s.failure_kind).toBe('blocked');
  });
});

describe('getDueTrackerUrls and the dormant / manual-pause states', () => {
  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
  });

  afterEach(() => {
    _setDbForTesting(null);
    resetCrypto();
  });

  const dueIds = (): number[] => getDueTrackerUrls().map(d => d.id);
  const sql = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

  it('a dormant seller is not due before next_retry_at and is due after it', () => {
    const { sellerId } = seedFlakySeller();
    // Checked a minute ago, so the normal interval would NOT make it due.
    updateTrackerUrl(sellerId, {
      status: 'dormant', dormant_step: 1, last_checked_at: sql(Date.now() - 60_000),
      next_retry_at: sql(Date.now() + DAY_MS),
    });
    expect(dueIds()).not.toContain(sellerId);

    updateTrackerUrl(sellerId, { next_retry_at: sql(Date.now() - 1_000) });
    expect(dueIds()).toContain(sellerId);
  });

  it('a dormant seller is not due on the normal interval alone', () => {
    const { sellerId } = seedFlakySeller();
    updateTrackerUrl(sellerId, {
      status: 'dormant', dormant_step: 2, last_checked_at: sql(Date.now() - 30 * DAY_MS),
      next_retry_at: sql(Date.now() + 2 * DAY_MS),
    });
    expect(dueIds()).not.toContain(sellerId);
  });

  it("Andy's manual pause is never auto-retried, even with a dormant seller past its retry time", () => {
    const { sellerId, trackerId } = seedFlakySeller();
    updateTracker(trackerId, { status: 'paused' });
    updateTrackerUrl(sellerId, { status: 'dormant', dormant_step: 3, next_retry_at: sql(Date.now() - DAY_MS) });
    expect(dueIds()).not.toContain(sellerId);

    // A never-checked active seller under a paused tracker isn't due either.
    updateTrackerUrl(sellerId, { status: 'active', next_retry_at: null, last_checked_at: null });
    expect(dueIds()).not.toContain(sellerId);
  });

  it('a manual pause survives a manual Check Now (seller results do not unpause it)', async () => {
    const { sellerId, trackerId } = seedFlakySeller();
    updateTracker(trackerId, { status: 'paused' });
    vi.mocked(extractPrice).mockResolvedValue({
      price: 50, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://example.com/item', title: null,
    });
    await checkTrackerUrl(sellerId, true);
    expect(getTrackerById(trackerId)!.status).toBe('paused');
  });

  it('blocked and legacy paused sellers are never due', () => {
    const { sellerId } = seedFlakySeller();
    updateTrackerUrl(sellerId, { status: 'blocked', last_checked_at: null });
    expect(dueIds()).not.toContain(sellerId);
    updateTrackerUrl(sellerId, { status: 'paused' });
    expect(dueIds()).not.toContain(sellerId);
  });

  it('a tracker rolled up to error (all sellers dormant) still gets its retries', () => {
    const { sellerId, trackerId } = seedFlakySeller();
    updateTracker(trackerId, { status: 'error' });
    updateTrackerUrl(sellerId, { status: 'dormant', dormant_step: 1, next_retry_at: sql(Date.now() - 1_000) });
    expect(dueIds()).toContain(sellerId);
  });
});

describe('nextDormantState', () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  const at = (days: number): string =>
    new Date(now + days * DAY_MS).toISOString().replace('T', ' ').slice(0, 19);

  it('enters at step 1 on the failure limit or on listing_gone', () => {
    expect(nextDormantState({ status: 'active', dormant_step: 0 }, 'network', config.maxConsecutiveFailures, now))
      .toEqual({ step: 1, nextRetryAt: at(1), entered: true });
    expect(nextDormantState({ status: 'active', dormant_step: 0 }, 'listing_gone', 1, now))
      .toEqual({ step: 1, nextRetryAt: at(1), entered: true });
    expect(nextDormantState({ status: 'active', dormant_step: 0 }, 'network', 1, now)).toBeNull();
  });

  it('enters at once for an address the owner may not reach (retrying soon cannot help)', () => {
    expect(nextDormantState({ status: 'active', dormant_step: 0 }, 'not_allowed', 1, now))
      .toEqual({ step: 1, nextRetryAt: at(1), entered: true });
    expect(nextDormantState({ status: 'active', dormant_step: 0 }, 'internal', 1, now)).toBeNull();
  });

  it('steps 1 → 2 → 3 → 3 on scheduled retries', () => {
    expect(nextDormantState({ status: 'dormant', dormant_step: 1 }, 'network', 4, now))
      .toEqual({ step: 2, nextRetryAt: at(3), entered: false });
    expect(nextDormantState({ status: 'dormant', dormant_step: 2 }, 'network', 5, now))
      .toEqual({ step: 3, nextRetryAt: at(7), entered: false });
    expect(nextDormantState({ status: 'dormant', dormant_step: 3 }, 'network', 6, now))
      .toEqual({ step: 3, nextRetryAt: at(7), entered: false });
  });
});
