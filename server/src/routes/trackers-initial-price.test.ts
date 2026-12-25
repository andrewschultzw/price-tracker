import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

// The page fetch and the alert senders are the only fakes: the check that
// records the first price is the real scheduler code.
vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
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
// Creating a tracker checks the store's address (a DNS lookup); no network here.
vi.mock('../net/egress.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../net/egress.js')>()),
  assertAllowedUrl: vi.fn().mockResolvedValue(undefined),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { setSetting, getDueTrackerUrls, createTracker, addTrackerUrl, addPriceRecord, deletePriceHistoryForTrackerUrl } from '../db/queries.js';
import { logger } from '../logger.js';
import { BACKGROUND_ALERTS_WAIT_MS, checkTrackerUrl, waitForBackgroundAlerts } from '../scheduler/cron.js';
import { REQUEST_DEADLINE_MS } from '../net/egress.js';
import { extractPrice } from '../scraper/extractor.js';
import { sendDiscordPriceAlert } from '../notifications/discord.js';
import { PREVIEW_TTL_MS, _resetPreviewsForTests } from '../scraper/preview-cache.js';
import { _resetStoreGapForTests } from '../scraper/store-gap.js';
import trackerRoutes from './trackers.js';

// Made-up users and stores only: this repo is public.
const URL = 'https://shop.example/products/widget';

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/trackers', authMiddleware, trackerRoutes);
  return app;
}

let app: express.Express;
let userId: number;
let cookie: string;

function seedUser(email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
}
const cookieFor = (id: number) => `access_token=${sessionToken({ userId: id, email: 'pat@example.test', role: 'user' })}`;

const priced = (price: number) => ({ price, currency: 'USD', strategy: 'json-ld', finalUrl: URL, title: 'Widget' });

const preview = (body: object, who = cookie) => {
  _resetStoreGapForTests(); // these tests read one store again and again
  return request(app).post('/api/trackers/test-scrape').set('Cookie', who).send(body);
};
const create = (body: object, who = cookie) =>
  request(app).post('/api/trackers').set('Cookie', who).send({ name: 'Widget', ...body });
const priceRows = (trackerId: number) =>
  getDb().prepare('SELECT price, currency, tracker_url_id FROM price_history WHERE tracker_id = ?').all(trackerId) as
    Array<{ price: number; currency: string; tracker_url_id: number }>;
const notifications = (trackerId: number) =>
  (getDb().prepare('SELECT COUNT(*) AS n FROM notifications WHERE tracker_id = ?').get(trackerId) as { n: number }).n;

beforeEach(() => {
  vi.clearAllMocks();
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  _resetPreviewsForTests();
  app = makeApp();
  userId = seedUser('pat@example.test');
  cookie = cookieFor(userId);
  vi.mocked(extractPrice).mockResolvedValue(priced(49.99));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a new tracker starts with the price its preview read', () => {
  it('shows the preview price as the current price right after creation', async () => {
    expect((await preview({ url: URL })).body.price).toBe(49.99);
    const res = await create({ url: URL });
    expect(res.status).toBe(201);
    expect(res.body.last_price).toBe(49.99);

    const page = await request(app).get(`/api/trackers/${res.body.id}`).set('Cookie', cookie);
    expect(page.body.last_price).toBe(49.99);
    expect(page.body.last_checked_at).toBeTruthy();
    // A real first observation: one history row, with currency and seller.
    const rows = priceRows(res.body.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ price: 49.99, currency: 'USD' });
    expect(rows[0].tracker_url_id).toBeTruthy();
    // The store was read once, for the preview: creating did not read it again.
    expect(extractPrice).toHaveBeenCalledTimes(1);
  });

  it('uses the preview made with the same selector, as the form sends it', async () => {
    await preview({ url: ` ${URL} `, css_selector: '.price' });
    const res = await create({ url: URL, css_selector: '.price' });
    expect(res.body.last_price).toBe(49.99);
  });

  it('without a preview, creating reads nothing and leaves the price to the first check (as before)', async () => {
    const res = await create({ url: URL });
    expect(res.body.last_price).toBeNull();
    expect(priceRows(res.body.id)).toHaveLength(0);
    expect(extractPrice).not.toHaveBeenCalled();
  });

  it.each([
    ['another URL', () => create({ url: 'https://shop.example/products/other' })],
    ['another selector', () => create({ url: URL, css_selector: '.sale-price' })],
    ['another user', () => {
      const other = seedUser('sam@example.test');
      return create({ url: URL }, cookieFor(other));
    }],
  ])('a preview is not used for %s', async (_label, make) => {
    await preview({ url: URL });
    const res = await make();
    expect(res.status).toBe(201);
    expect(res.body.last_price).toBeNull();
    expect(priceRows(res.body.id)).toHaveLength(0);
  });

  it('a preview older than ten minutes is not used', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await preview({ url: URL });
    vi.setSystemTime(Date.now() + PREVIEW_TTL_MS + 1000);
    expect((await create({ url: URL })).body.last_price).toBeNull();
  });

  it('a preview is used once: a second tracker for the same page waits for its first check', async () => {
    await preview({ url: URL });
    expect((await create({ url: URL })).body.last_price).toBe(49.99);
    expect((await create({ url: URL })).body.last_price).toBeNull();
  });

  it('a later preview that failed replaces an earlier good one', async () => {
    await preview({ url: URL });
    vi.mocked(extractPrice).mockRejectedValueOnce(new Error('page not found'));
    expect((await preview({ url: URL })).status).toBe(422);
    expect((await create({ url: URL })).body.last_price).toBeNull();
  });

  it('an Amazon link is previewed in the form the tracker will check', async () => {
    const pasted = 'https://www.amazon.com/dp/B0MADEUP01?smid=MADEUPSELLER&psc=1';
    await preview({ url: pasted });
    expect(vi.mocked(extractPrice).mock.calls[0][0]).toBe('https://www.amazon.com/dp/B0MADEUP01');
    const res = await create({ url: pasted });
    expect(res.body.url).toBe('https://www.amazon.com/dp/B0MADEUP01');
    expect(res.body.last_price).toBe(49.99);
  });

  it('a preview of something that is not a URL still fails plainly (no 500)', async () => {
    vi.mocked(extractPrice).mockRejectedValueOnce(new TypeError('Invalid URL'));
    const res = await preview({ url: 'not a url at all' });
    expect(res.status).toBe(422);
  });

  it('a failed preview leaves nothing to use', async () => {
    vi.mocked(extractPrice).mockRejectedValueOnce(new Error('page not found'));
    expect((await preview({ url: URL })).status).toBe(422);
    expect((await create({ url: URL })).body.last_price).toBeNull();
  });

  it('if recording the preview fails, the new tracker is left as if just created: no error, due on the next tick', async () => {
    // No mocks: the real check runs and the price insert itself fails.
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE INSERT ON price_history
      BEGIN SELECT RAISE(ABORT, 'database is locked (made-up)'); END;`);
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(res.status).toBe(201);
    expect(res.body.last_price).toBeNull();

    const seller = getDb().prepare(
      'SELECT id, status, consecutive_failures, failure_kind, last_error, last_checked_at FROM tracker_urls WHERE tracker_id = ?',
    ).get(res.body.id) as { id: number; status: string; consecutive_failures: number; failure_kind: string | null; last_error: string | null; last_checked_at: string | null };
    expect(seller).toMatchObject({ status: 'active', consecutive_failures: 0, failure_kind: null, last_error: null, last_checked_at: null });
    expect(getDueTrackerUrls().some(d => d.id === seller.id)).toBe(true);
    // The tracker (its aggregates) shows no failure either.
    expect(res.body).toMatchObject({ status: 'active', last_error: null, consecutive_failures: 0, last_checked_at: null });
    // No success line for a recording that failed; a warning instead.
    expect(info.mock.calls.some(c => c[1] === 'New tracker recorded the price its preview read')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id }),
      'Could not record the preview price on a new tracker; the first scheduled check will',
    );
  });

  it('if the database is still failing when the seller is put back, the tracker was created: 201, not 500', async () => {
    // A 500 here would have the user add the same tracker again.
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE INSERT ON price_history
      BEGIN SELECT RAISE(ABORT, 'disk I/O error (made-up)'); END;
      CREATE TRIGGER made_up_update_failure BEFORE UPDATE ON tracker_urls
      BEGIN SELECT RAISE(ABORT, 'disk I/O error (made-up)'); END;`);
    const error = vi.spyOn(logger, 'error');
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(res.status).toBe(201);
    expect(res.body.id).toEqual(expect.any(Number));
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM trackers').get() as { n: number }).n).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id }),
      'Could not settle a new tracker after recording its preview; the tracker was created',
    );
  });

  it('a price row the seller never got (its write failed) is not taken as recorded: the seller is due on the next tick', async () => {
    // History that must survive: another user's tracker on the same page,
    // with two sellers, so the new tracker's id and its seller's id differ
    // (a delete by the wrong column, or too wide, would show).
    const other = seedUser('sam@example.test');
    const theirs = createTracker({ name: 'Widget (theirs)', url: URL, user_id: other });
    const theirOtherSeller = addTrackerUrl(theirs.id, 'https://shop.example/products/widget-blue');
    const theirSeller = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ? AND position = 0').get(theirs.id) as { id: number }).id;
    addPriceRecord(theirs.id, 52, 'USD', theirSeller, 'json-ld');
    addPriceRecord(theirs.id, 51, 'USD', theirOtherSeller.id, 'json-ld');
    // The price insert succeeds; the seller write that follows fails.
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE UPDATE ON tracker_urls
      WHEN NEW.availability = 'in_stock' AND OLD.availability <> 'in_stock'
      BEGIN SELECT RAISE(ABORT, 'database is locked (made-up)'); END;`);
    const warn = vi.spyOn(logger, 'warn');
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ last_price: null, last_error: null, consecutive_failures: 0, last_checked_at: null });
    // The price row did land before the seller write failed, and was removed.
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id, strayRows: 1 }),
      'Could not record the preview price on a new tracker; the first scheduled check will',
    );
    const seller = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as { id: number };
    expect(getDueTrackerUrls().some(d => d.id === seller.id)).toBe(true);
    // The stray price row goes too: the seller starts with no history, and
    // its first check isn't measured against a price it never had.
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM price_history WHERE tracker_id = ?').get(res.body.id)).toEqual({ n: 0 });
    // Ids differ, so the delete's scope is really tested.
    expect(seller.id).not.toBe(res.body.id);
    // Every other row is untouched.
    expect(priceRows(theirs.id).map(r => r.price).sort()).toEqual([51, 52]);
  });

  it('the stray-row delete needs both ids to match: a wrong tracker id deletes nothing', () => {
    const t = createTracker({ name: 'Widget', url: URL, user_id: userId });
    const seller = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(t.id) as { id: number }).id;
    addPriceRecord(t.id, 49.99, 'USD', seller, 'json-ld');
    expect(deletePriceHistoryForTrackerUrl(seller, t.id + 100)).toBe(0);
    expect(priceRows(t.id)).toHaveLength(1);
    expect(deletePriceHistoryForTrackerUrl(seller, t.id)).toBe(1);
    expect(priceRows(t.id)).toHaveLength(0);
  });

  it('an AI-read preview held by the AI gate is not a failure, and the seller is read on the next tick', async () => {
    vi.mocked(extractPrice).mockResolvedValue({ ...priced(49.99), strategy: 'ai_fallback' });
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(res.status).toBe(201);
    // The gate stores no price, by design.
    expect(res.body.last_price).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM price_history WHERE tracker_id = ?').get(res.body.id)).toEqual({ n: 0 });
    const seller = getDb().prepare('SELECT id, last_checked_at, last_error FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as
      { id: number; last_checked_at: string | null; last_error: string | null };
    expect(seller).toMatchObject({ last_checked_at: null, last_error: null });
    expect(getDueTrackerUrls().some(d => d.id === seller.id)).toBe(true);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id, strayRows: 0 }),
      'New tracker checked its preview; the AI-read price was not stored, so the first scheduled check reads the page',
    );
    expect(warn.mock.calls.some(c => c[1] === 'Could not record the preview price on a new tracker; the first scheduled check will')).toBe(false);
  });

  it('an AI-read preview whose check failed is still a failure (warned), not an AI hold', async () => {
    vi.mocked(extractPrice).mockResolvedValue({ ...priced(49.99), strategy: 'ai_fallback' });
    // The gate's healthy write fails; the check records the failure.
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE UPDATE ON tracker_urls
      WHEN NEW.last_checked_at IS NOT NULL AND NEW.consecutive_failures = 0
      BEGIN SELECT RAISE(ABORT, 'database is locked (made-up)'); END;`);
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(res.status).toBe(201);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id }),
      'Could not record the preview price on a new tracker; the first scheduled check will',
    );
    expect(info.mock.calls.some(c => typeof c[1] === 'string' && c[1].startsWith('New tracker checked its preview'))).toBe(false);
  });

  it('a check that threw after the reading was written is not logged as recorded', async () => {
    // The price and seller are written; updating the tracker's totals
    // fails, and so does writing that failure down, so the check throws.
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE UPDATE ON trackers
      WHEN NEW.last_price IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'database is locked (made-up)'); END;
      CREATE TRIGGER made_up_failure_write BEFORE UPDATE ON tracker_urls
      WHEN NEW.consecutive_failures > 0
      BEGIN SELECT RAISE(ABORT, 'disk I/O error (made-up)'); END;`);
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    await preview({ url: URL });
    const res = await create({ url: URL, threshold_price: 60 });
    expect(res.status).toBe(201);
    expect(priceRows(res.body.id)).toHaveLength(1);
    expect(info.mock.calls.some(c => c[1] === 'New tracker recorded the price its preview read')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id, err: expect.any(String) }),
      'New tracker recorded its preview price, but the check failed after',
    );
  });

  it("a check that wrote no reading (availability unchanged) isn't logged as recorded", async () => {
    // Every step succeeds, but the seller's availability ends where it began:
    // the seller never got the preview's reading.
    getDb().exec(`CREATE TRIGGER made_up_undo AFTER UPDATE OF availability ON tracker_urls
      WHEN NEW.availability <> 'unknown'
      BEGIN UPDATE tracker_urls SET availability = 'unknown' WHERE id = NEW.id; END;`);
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(res.status).toBe(201);
    expect(info.mock.calls.some(c => c[1] === 'New tracker recorded the price its preview read')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id }),
      'Could not record the preview price on a new tracker; the first scheduled check will',
    );
    const seller = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as { id: number };
    expect(getDueTrackerUrls().some(d => d.id === seller.id)).toBe(true);
  });

  it('a preview never changes a seller on a store known to block us', async () => {
    const blocked = 'https://www.homedepot.com/p/made-up-widget/100000001';
    await preview({ url: blocked });
    const res = await create({ url: blocked });
    const seller = getDb().prepare('SELECT status FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as { status: string };
    expect(seller.status).toBe('blocked');
    expect(priceRows(res.body.id)).toHaveLength(0);
  });

  it('a link with a trailing no-break space is a different page: its preview is not used', async () => {
    // The URL parser keeps (and encodes) a no-break space, but trim() drops
    // it, so "X " was read as another page than the tracker for "X".
    await preview({ url: `${URL} ` });
    expect(vi.mocked(extractPrice).mock.calls[0][0]).toBe(`${URL} `);
    const res = await create({ url: `${URL} ` });
    expect(res.status).toBe(201);
    expect(res.body.url).toBe(URL);
    expect(res.body.last_price).toBeNull();
  });

  it('an out-of-stock preview starts the tracker out of stock, with no price', async () => {
    vi.mocked(extractPrice).mockResolvedValue({ outOfStock: true, finalUrl: URL, title: 'Widget' } as never);
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(res.body.last_price).toBeNull();
    expect(priceRows(res.body.id)).toHaveLength(0);
    const seller = getDb().prepare('SELECT availability, last_checked_at FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as
      { availability: string; last_checked_at: string | null };
    expect(seller.availability).toBe('out_of_stock');
    expect(seller.last_checked_at).toBeTruthy();
  });
});

describe('a new tracker whose preview price already meets its target', () => {
  beforeEach(() => setSetting('discord_webhook_url', 'https://discord.example/api/webhooks/made-up', userId));

  it('alerts once at creation, and the next scheduled check at the same price does not alert again', async () => {
    await preview({ url: URL });
    const res = await create({ url: URL, threshold_price: 60 });
    expect(res.body.last_price).toBe(49.99);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(notifications(res.body.id)).toBe(1);

    // The first scheduled check reads the same price: the alert cooldown holds.
    const seller = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as { id: number };
    await checkTrackerUrl(seller.id);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(notifications(res.body.id)).toBe(1);
    expect(priceRows(res.body.id)).toHaveLength(2);
  });

  it('an alert whose recording fails is logged, not lost; the price is kept, and is not read (or alerted) again at once', async () => {
    // The price row is written and the alert sent (after the reply);
    // recording the alert (its cooldown row) then fails.
    getDb().exec(`CREATE TRIGGER made_up_failure BEFORE INSERT ON notifications
      BEGIN SELECT RAISE(ABORT, 'database is locked (made-up)'); END;`);
    const error = vi.spyOn(logger, 'error');
    const info = vi.spyOn(logger, 'info');
    await preview({ url: URL });
    const res = await create({ url: URL, threshold_price: 60 });
    await waitForBackgroundAlerts();
    expect(res.status).toBe(201);
    expect(res.body.last_price).toBe(49.99);
    expect(priceRows(res.body.id)).toHaveLength(1);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    const seller = getDb().prepare('SELECT id, last_checked_at, consecutive_failures FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as
      { id: number; last_checked_at: string | null; consecutive_failures: number };
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: res.body.id, trackerUrlId: seller.id, channels: ['discord'], err: expect.any(Error) }),
      'Price alert sent in the background, but recording it failed',
    );
    // The check itself was healthy: the reading is recorded.
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ trackerId: res.body.id }), 'New tracker recorded the price its preview read');
    expect(seller.consecutive_failures).toBe(0);
    // Not due on the next tick: that would store the price again and,
    // with no cooldown row, send the same alert again within a minute.
    expect(seller.last_checked_at).toBeTruthy();
    expect(getDueTrackerUrls().some(d => d.id === seller.id)).toBe(false);
  });

  it('a tracker deleted while its alert is sent: the alert went out, nothing to record, no error', async () => {
    let answer!: (ok: boolean) => void;
    vi.mocked(sendDiscordPriceAlert).mockImplementationOnce(() => new Promise<boolean>(r => { answer = r; }));
    const error = vi.spyOn(logger, 'error');
    const info = vi.spyOn(logger, 'info');
    await preview({ url: URL });
    const res = await create({ url: URL, threshold_price: 60 });
    const sellerId = (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as { id: number }).id;
    expect((await request(app).delete(`/api/trackers/${res.body.id}`).set('Cookie', cookie)).status).toBeLessThan(300);

    answer(true);
    await waitForBackgroundAlerts();
    expect(notifications(res.body.id)).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      { trackerId: res.body.id, trackerUrlId: sellerId, channels: ['discord'], err: expect.any(Error) },
      'Price alert sent in the background; its seller was deleted meanwhile, so it is not recorded',
    );
  });

  it('a seller deleted while its alert is sent (its tracker kept): nothing to record, no error', async () => {
    const t = createTracker({ user_id: userId, name: 'Widget', url: URL, threshold_price: 60 });
    let answer!: (ok: boolean) => void;
    vi.mocked(sendDiscordPriceAlert).mockImplementationOnce(() => new Promise<boolean>(r => { answer = r; }));
    const error = vi.spyOn(logger, 'error');
    const info = vi.spyOn(logger, 'info');
    const res = await request(app).post(`/api/trackers/${t.id}/urls`).set('Cookie', cookie)
      .send({ url: 'https://other-shop.example/p/widget' });
    expect(res.status).toBe(201);
    const added = (res.body as Array<{ id: number; url: string }>).find(s => s.url.includes('other-shop'))!;
    getDb().prepare('DELETE FROM tracker_urls WHERE id = ?').run(added.id);

    answer(true);
    await waitForBackgroundAlerts();
    expect(notifications(t.id)).toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: t.id, trackerUrlId: added.id, channels: ['discord'] }),
      'Price alert sent in the background; its seller was deleted meanwhile, so it is not recorded',
    );
  });

  it('a slow alert receiver does not hold the create: the reply comes first, the alert after', async () => {
    let answer!: (ok: boolean) => void;
    vi.mocked(sendDiscordPriceAlert).mockImplementationOnce(() => new Promise<boolean>(r => { answer = r; }));
    await preview({ url: URL });
    const res = await create({ url: URL, threshold_price: 60 });
    expect(res.status).toBe(201);
    expect(res.body.last_price).toBe(49.99);
    // The send started, but hasn't answered: nothing recorded yet.
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(notifications(res.body.id)).toBe(0);

    answer(true);
    await waitForBackgroundAlerts();
    expect(notifications(res.body.id)).toBe(1);
    // One tracker, one reading, one alert: nothing ran twice.
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM trackers').get() as { n: number }).n).toBe(1);
    expect(priceRows(res.body.id)).toHaveLength(1);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
  });

  it('adding a seller with a slow alert receiver: the reply comes first, the alert after', async () => {
    const t = createTracker({ user_id: userId, name: 'Widget', url: URL, threshold_price: 60 });
    let answer!: (ok: boolean) => void;
    vi.mocked(sendDiscordPriceAlert).mockImplementationOnce(() => new Promise<boolean>(r => { answer = r; }));
    const res = await request(app).post(`/api/trackers/${t.id}/urls`).set('Cookie', cookie)
      .send({ url: 'https://other-shop.example/p/widget' });
    expect(res.status).toBe(201);
    const added = (res.body as Array<{ url: string; last_price: number | null }>).find(s => s.url.includes('other-shop'))!;
    expect(added.last_price).toBe(49.99);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(notifications(t.id)).toBe(0);

    answer(true);
    await waitForBackgroundAlerts();
    expect(notifications(t.id)).toBe(1);
  });

  it('shutdown waits for an alert still being sent, so its cooldown row lands; but not for ever', async () => {
    let answer!: (ok: boolean) => void;
    vi.mocked(sendDiscordPriceAlert).mockImplementationOnce(() => new Promise<boolean>(r => { answer = r; }));
    await preview({ url: URL });
    const res = await create({ url: URL, threshold_price: 60 });

    // Never answered: the wait gives up after its limit.
    const start = Date.now();
    await waitForBackgroundAlerts(50);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(notifications(res.body.id)).toBe(0);

    // Answered while waiting: the wait ends once the row is written.
    let done = false;
    const waiting = waitForBackgroundAlerts(10_000).then(() => { done = true; });
    await new Promise(r => setTimeout(r, 20));
    expect(done).toBe(false);
    answer(true);
    await waiting;
    expect(notifications(res.body.id)).toBe(1);
  });

  it("shutdown's wait outlasts a send's deadline after the AI line's wait", () => {
    // The sends run side by side, each cut at REQUEST_DEADLINE_MS, after at
    // most 3 s waiting for the AI line.
    expect(BACKGROUND_ALERTS_WAIT_MS).toBeGreaterThan(REQUEST_DEADLINE_MS + 3_000);
  });

  it('a create retried after a slow reply makes no second alert for the first tracker', async () => {
    let answer!: (ok: boolean) => void;
    vi.mocked(sendDiscordPriceAlert).mockImplementationOnce(() => new Promise<boolean>(r => { answer = r; }));
    await preview({ url: URL });
    const first = await create({ url: URL, threshold_price: 60 });
    // The user tries again (no preview left: it is used once).
    const again = await create({ url: URL, threshold_price: 60 });
    answer(true);
    await waitForBackgroundAlerts();
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(priceRows(first.body.id)).toHaveLength(1);
    expect(priceRows(again.body.id)).toHaveLength(0);
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(notifications(first.body.id)).toBe(1);
  });

  it("a preview read for one condition is not recorded on a store of another, whose offer may cost something else", async () => {
    await preview({ url: URL, condition: 'new' });
    const res = await create({ url: URL, threshold_price: 60, condition: 'refurb' });
    expect(priceRows(res.body.id)).toHaveLength(0);
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(getDueTrackerUrls().map(s => s.tracker_id)).toContain(res.body.id); // read on the next tick instead
  });

  it('the preview reads for the condition asked, and refuses one we do not know', async () => {
    await preview({ url: URL, condition: 'refurb' });
    expect(vi.mocked(extractPrice)).toHaveBeenLastCalledWith(URL, undefined, expect.objectContaining({ condition: 'refurb' }));
    vi.mocked(extractPrice).mockClear();
    expect((await preview({ url: URL, condition: 'mint' })).status).toBe(400);
    expect(extractPrice).not.toHaveBeenCalled();
  });

  it('an alert at creation carries the condition chosen in the form', async () => {
    await preview({ url: URL, condition: 'open_box' });
    const res = await create({ url: URL, threshold_price: 60, condition: 'open_box' });
    const seller = getDb().prepare('SELECT condition FROM tracker_urls WHERE tracker_id = ?').get(res.body.id) as { condition: string };
    expect(seller.condition).toBe('open_box');
    expect(sendDiscordPriceAlert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(sendDiscordPriceAlert).mock.calls[0])).toContain('open_box');
  });

  it('does not alert when the preview price is above the target', async () => {
    await preview({ url: URL });
    const res = await create({ url: URL, threshold_price: 40 });
    expect(res.body.last_price).toBe(49.99);
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
  });

  it('does not call a first observation a new low', async () => {
    await preview({ url: URL });
    const res = await create({ url: URL });
    expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
    expect(notifications(res.body.id)).toBe(0);
  });
});
