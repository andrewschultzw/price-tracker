import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../notifications/ntfy.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../notifications/ntfy.js')>()),
  sendNtfyDigest: vi.fn(async () => true),
  sendNtfyPriceAlert: vi.fn(async () => true),
}));

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { addNotification, createTracker, getTrackerUrlById, getDueTrackerUrls, setSetting, getAllTrackers } from '../db/queries.js';
import { sendNtfyDigest, sendNtfyPriceAlert } from '../notifications/ntfy.js';
import { createAppKey } from '../app-keys/keys.js';
import {
  browserBoxTick,
  claimBrowserJob,
  classifyBoxPage,
  submitBrowserResult,
  heartbeatBrowserJob,
  abandonBrowserJob,
  getBrowserJob,
  sendDueVerifyPings,
  expireBrowserJobs,
  browserBoxStatus,
  BrowserJobStateError,
  requestBoxCheck,
  resumeBrowserBoxHost,
  _resetBrowserBoxWarningsForTests,
} from './browser-box.js';
import { enqueueSellerCheck } from './cron.js';
import { logger } from '../logger.js';

// Every value here is made up. The Home Depot page is a fixture with the
// real page's structure and invented content (price 42.97).
const HD_HTML = readFileSync(join(__dirname, '../scraper/strategies/__fixtures__/homedepot-pip-madeup.html'), 'utf-8');
const HD_URL = 'https://www.homedepot.com/p/Example-10-pc-Hex-Bit-Set-00-00-0000/100000001';
const CHALLENGE_HTML = '<html><head><title>Just a moment...</title></head><body>checking</body></html>';
const AKAMAI_DENIED_HTML =
  '<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>' +
  'Reference&#32;#18.0000.0000.0000 https://errors.edgesuite.net/18.0000</body></html>';

const MIN = 60_000;
const HOUR = 60 * MIN;
// 10:00 in America/Chicago (CST, UTC-6).
const T10 = Date.UTC(2026, 11, 14, 16, 0);

const ENV_KEYS = [
  'BROWSER_BOX_ENABLED', 'BROWSER_BOX_TOKEN_SHA256', 'BROWSER_BOX_HOSTS', 'BROWSER_BOX_VIEW_URL',
  'BROWSER_BOX_DAILY_BUDGET', 'BROWSER_BOX_HOST_DAILY_CAP', 'BROWSER_BOX_HOST_GAP_MIN',
  'BROWSER_BOX_MIN_GAP_MIN', 'BROWSER_BOX_GAP_JITTER_MIN', 'BROWSER_BOX_WINDOW', 'BROWSER_BOX_TZ',
];

function enable(extra: Record<string, string> = {}): void {
  process.env.BROWSER_BOX_ENABLED = 'true';
  process.env.BROWSER_BOX_TOKEN_SHA256 = createHash('sha256').update('box-token').digest('hex');
  process.env.BROWSER_BOX_HOSTS = 'homedepot.com';
  process.env.BROWSER_BOX_VIEW_URL = 'http://box.example:6080/vnc.html';
  Object.assign(process.env, extra);
}

function seedUser(role: 'admin' | 'user', email: string): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'U', ?, 1)`,
  ).run(email, role).lastInsertRowid);
}

function seedSeller(userId: number, url = HD_URL): number {
  const tracker = createTracker({ name: 'Bit set', url, user_id: userId });
  return (getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').get(tracker.id) as { id: number }).id;
}

const half = () => 0.5;
const zero = () => 0;

function jobsFor(sellerId: number) {
  return getDb().prepare('SELECT * FROM browser_jobs WHERE tracker_url_id = ? ORDER BY id').all(sellerId) as { id: number; state: string; not_before_ms: number }[];
}

/** Route, plan with not_before = now (rand 0), and claim. */
function claimNow(now = T10) {
  browserBoxTick(now, zero);
  const claimed = claimBrowserJob(now, zero);
  if (!claimed) throw new Error('nothing claimed');
  return claimed;
}

beforeEach(() => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  for (const k of ENV_KEYS) delete process.env[k];
  _resetBrowserBoxWarningsForTests();
  vi.clearAllMocks();
});

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  _setDbForTesting(null);
  resetCrypto();
});

describe('routing', () => {
  it("moves an admin's parked Home Depot seller to the box and makes it active", () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    const sellerId = seedSeller(admin);
    expect(getTrackerUrlById(sellerId)!.status).toBe('blocked'); // parked at creation

    browserBoxTick(T10, half);

    const seller = getTrackerUrlById(sellerId)!;
    expect(seller.fetch_via).toBe('browser_box');
    expect(seller.status).toBe('active');
    expect(seller.last_error).toBeNull();
    // ...and the server's own scheduler never picks it up.
    expect(getDueTrackerUrls().map(s => s.id)).not.toContain(sellerId);
  });

  it("leaves an admin's private item alone, and takes one back that an older build sent there", () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    const key = createAppKey(admin, 'Helper');
    if (!key.ok) throw new Error('no key');
    const t = createTracker({ name: 'Bit set', url: HD_URL, user_id: admin, app_key_id: key.summary.id });
    const store = getDb().prepare('SELECT id FROM tracker_urls WHERE tracker_id = ?').pluck().get(t.id) as number;
    browserBoxTick(T10, zero);
    expect(getTrackerUrlById(store)).toMatchObject({ fetch_via: 'server', status: 'blocked' });
    expect(jobsFor(store)).toEqual([]);

    // An older build doesn't know the mark.
    getDb().prepare('UPDATE trackers SET app_key_id = NULL WHERE id = ?').run(t.id);
    browserBoxTick(T10, zero);
    expect(jobsFor(store)).toEqual([expect.objectContaining({ state: 'queued' })]);
    getDb().prepare('UPDATE trackers SET app_key_id = ? WHERE id = ?').run(key.summary.id, t.id);
    browserBoxTick(T10, zero);
    expect(getTrackerUrlById(store)!.fetch_via).toBe('server');
    expect(jobsFor(store)).toEqual([expect.objectContaining({ state: 'failed' })]);
    expect(claimBrowserJob(T10, zero)).toBeNull();
  });

  it("before that first tick, a private item's page isn't handed out, nor taken when it was out already", async () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    const key = createAppKey(admin, 'Helper');
    if (!key.ok) throw new Error('no key');
    const store = seedSeller(admin);
    const mark = (id: number | null) => getDb().prepare('UPDATE trackers SET app_key_id = ?').run(id);
    browserBoxTick(T10, zero);
    mark(key.summary.id);
    expect(claimBrowserJob(T10, zero)).toBeNull();
    mark(null);
    const job = claimBrowserJob(T10, zero)!;
    expect(job).not.toBeNull();
    mark(key.summary.id);
    await expect(submitBrowserResult(job.job_id, { html: HD_HTML, finalUrl: HD_URL, httpStatus: 200 }, T10 + MIN)).rejects.toThrow('not open');
    expect(getTrackerUrlById(store)).toMatchObject({ fetch_via: 'server', last_price: null });
    expect(jobsFor(store)).toEqual([expect.objectContaining({ state: 'failed' })]);
  });

  it("leaves other users' sellers, other hosts and Shopify stores alone", () => {
    enable({ BROWSER_BOX_HOSTS: 'homedepot.com,myshopify.com' });
    const user = seedUser('user', 'u@example.com');
    const admin = seedUser('admin', 'a@example.com');
    const theirs = seedSeller(user);
    const other = seedSeller(admin, 'https://store.example/p/1');
    const shopify = seedSeller(admin, 'https://acme.myshopify.com/products/x');

    browserBoxTick(T10, half);

    expect(getTrackerUrlById(theirs)!.fetch_via).toBe('server');
    expect(getTrackerUrlById(theirs)!.status).toBe('blocked');
    expect(getTrackerUrlById(other)!.fetch_via).toBe('server');
    expect(getTrackerUrlById(shopify)!.fetch_via).toBe('server');
  });

  it('turning the feature off routes sellers back, re-parks them and cancels their jobs', () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, half);
    expect(jobsFor(sellerId).map(j => j.state)).toEqual(['queued']);

    delete process.env.BROWSER_BOX_ENABLED;
    browserBoxTick(T10 + MIN, half);

    const seller = getTrackerUrlById(sellerId)!;
    expect(seller.fetch_via).toBe('server');
    expect(seller.status).toBe('blocked');
    expect(jobsFor(sellerId).map(j => j.state)).toEqual(['failed']);
  });

  it('stays off when the token hash is missing', () => {
    enable({ BROWSER_BOX_TOKEN_SHA256: 'not-a-hash' });
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, half);
    expect(getTrackerUrlById(sellerId)!.fetch_via).toBe('server');
  });
});

describe('planning', () => {
  it('plans one job at a random time in the rest of today\'s daytime window', () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, half);
    browserBoxTick(T10 + MIN, half); // no second job

    const jobs = jobsFor(sellerId);
    expect(jobs).toHaveLength(1);
    // Halfway between 10:00 and 22:00 local = 16:00 local.
    expect(jobs[0].not_before_ms).toBe(T10 + 6 * HOUR);
  });

  it('after a check today, the next one is tomorrow', () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const job = claimNow();
    getDb().prepare(`UPDATE browser_jobs SET state = 'done', finished_at_ms = ? WHERE id = ?`).run(T10 + MIN, job.job_id);

    browserBoxTick(T10 + 2 * MIN, zero);

    const next = jobsFor(sellerId).at(-1)!;
    expect(next.state).toBe('queued');
    expect(next.not_before_ms).toBe(T10 - 2 * HOUR + 24 * HOUR); // 08:00 tomorrow
  });

  it('late in the evening, plans for tomorrow', () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const at2130 = T10 + 11.5 * HOUR;
    browserBoxTick(at2130, zero);
    expect(jobsFor(sellerId)[0].not_before_ms).toBe(T10 - 2 * HOUR + 24 * HOUR);
  });

  it("plans nothing for an owner who is paused or deactivated, and resumes when they're back", () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    const sellerId = seedSeller(admin);
    for (const held of [`paused_at = '2026-12-01 03:00:00', paused_reason = 'inactive'`, 'is_active = 0']) {
      getDb().prepare(`UPDATE users SET ${held} WHERE id = ?`).run(admin);
      browserBoxTick(T10, zero);
      expect(jobsFor(sellerId)).toEqual([]);
      getDb().prepare(`UPDATE users SET is_active = 1, paused_at = NULL, paused_reason = NULL WHERE id = ?`).run(admin);
    }
    browserBoxTick(T10, zero);
    expect(jobsFor(sellerId).map(j => j.state)).toEqual(['queued']);
  });
});

describe('claiming and pacing', () => {
  it('skips a queued job whose owner was paused or deactivated since', () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    seedSeller(admin);
    browserBoxTick(T10, zero);
    for (const held of [`paused_at = '2026-12-01 03:00:00', paused_reason = 'inactive'`, 'is_active = 0']) {
      getDb().prepare(`UPDATE users SET ${held} WHERE id = ?`).run(admin);
      expect(claimBrowserJob(T10, zero)).toBeNull();
      getDb().prepare(`UPDATE users SET is_active = 1, paused_at = NULL, paused_reason = NULL WHERE id = ?`).run(admin);
    }
    expect(claimBrowserJob(T10, zero)).not.toBeNull();
  });

  it('hands out a due job with its URL and a lease', () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    expect(claimed.url).toBe(HD_URL);
    expect(claimed.host).toBe('homedepot.com');
    expect(getBrowserJob(claimed.job_id)!.state).toBe('claimed');
    expect(jobsFor(sellerId)).toHaveLength(1);
  });

  it('gives nothing when off, at night, or before a job is due', () => {
    const admin = seedUser('admin', 'a@example.com');
    seedSeller(admin);
    expect(claimBrowserJob(T10, zero)).toBeNull(); // off
    enable();
    browserBoxTick(T10, half); // due at 16:00
    expect(claimBrowserJob(T10, zero)).toBeNull();
    expect(claimBrowserJob(T10 + 13 * HOUR, zero)).toBeNull(); // 23:00
  });

  it('one page at a time, then a gap before the next', () => {
    enable({ BROWSER_BOX_HOSTS: 'homedepot.com,store.example' });
    const admin = seedUser('admin', 'a@example.com');
    seedSeller(admin);
    seedSeller(admin, 'https://store.example/p/1');
    const first = claimNow();
    expect(claimBrowserJob(T10 + MIN, zero)).toBeNull(); // first still out
    getDb().prepare(`UPDATE browser_jobs SET state = 'done', finished_at_ms = ? WHERE id = ?`).run(T10 + MIN, first.job_id);
    expect(claimBrowserJob(T10 + 2 * MIN, zero)).toBeNull(); // within the 3-minute gap
    expect(claimBrowserJob(T10 + 3 * MIN, zero)).not.toBeNull();
  });

  it('spaces loads of one host and caps them per day', () => {
    enable({ BROWSER_BOX_HOST_DAILY_CAP: '2' });
    const admin = seedUser('admin', 'a@example.com');
    const a = seedSeller(admin);
    const b = seedSeller(admin, 'https://www.homedepot.com/p/Other/100000002');
    const c = seedSeller(admin, 'https://www.homedepot.com/p/Third/100000003');
    const first = claimNow();
    getDb().prepare(`UPDATE browser_jobs SET state = 'done', finished_at_ms = ? WHERE id = ?`).run(T10 + MIN, first.job_id);
    expect(claimBrowserJob(T10 + 10 * MIN, zero)).toBeNull(); // host gap 20 min
    const second = claimBrowserJob(T10 + 20 * MIN, zero)!;
    expect(second).not.toBeNull();
    getDb().prepare(`UPDATE browser_jobs SET state = 'done', finished_at_ms = ? WHERE id = ?`).run(T10 + 21 * MIN, second.job_id);
    expect(claimBrowserJob(T10 + 60 * MIN, zero)).toBeNull(); // cap of 2 reached
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('stops for the day when the budget is spent', () => {
    enable({ BROWSER_BOX_DAILY_BUDGET: '1', BROWSER_BOX_HOSTS: 'homedepot.com,store.example' });
    const admin = seedUser('admin', 'a@example.com');
    seedSeller(admin);
    seedSeller(admin, 'https://store.example/p/1');
    const first = claimNow();
    getDb().prepare(`UPDATE browser_jobs SET state = 'done', finished_at_ms = ? WHERE id = ?`).run(T10 + MIN, first.job_id);
    expect(claimBrowserJob(T10 + HOUR, zero)).toBeNull();
  });

  it('a lapsed lease puts the job back in the queue', () => {
    enable();
    seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    expect(heartbeatBrowserJob(claimed.job_id, T10 + 5 * MIN)).not.toBeNull();
    expireBrowserJobs(T10 + 14 * MIN);
    expect(getBrowserJob(claimed.job_id)!.state).toBe('claimed'); // heartbeat extended it
    expireBrowserJobs(T10 + 16 * MIN);
    const job = getBrowserJob(claimed.job_id)!;
    expect(job.state).toBe('queued');
    expect(job.not_before_ms).toBe(T10 + 46 * MIN);
  });

  it('an abandoned job is retried later', () => {
    enable();
    seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    expect(abandonBrowserJob(claimed.job_id, 'tab crashed', T10 + MIN)).toBe(true);
    expect(getBrowserJob(claimed.job_id)!.state).toBe('queued');
    expect(abandonBrowserJob(claimed.job_id, 'again', T10 + 2 * MIN)).toBe(false); // not out any more
  });
});

describe('results', () => {
  it('a normal page is extracted and recorded like any check', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();

    const res = await submitBrowserResult(claimed.job_id, { html: HD_HTML, finalUrl: HD_URL, httpStatus: 200 }, T10 + MIN);

    expect(res).toEqual({ verdict: 'ok', keep_tab: false });
    expect(getBrowserJob(claimed.job_id)!.state).toBe('done');
    const seller = getTrackerUrlById(sellerId)!;
    expect(seller.last_price).toBe(42.97);
    expect(seller.status).toBe('active');
    expect(seller.consecutive_failures).toBe(0);
    const row = getDb().prepare('SELECT price, source FROM price_history WHERE tracker_url_id = ?').get(sellerId);
    expect(row).toEqual({ price: 42.97, source: 'json-ld' });
  });

  it.each([['new', 249], ['refurb', 216]] as const)('a page that sells it in two conditions: a store labelled %s gets $%d', async (label, price) => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    getDb().prepare('UPDATE tracker_urls SET condition = ? WHERE id = ?').run(label, sellerId);
    const claimed = claimNow();
    const offer = (p: number, c: string) => ({ '@type': 'Offer', price: p, itemCondition: `https://schema.org/${c}Condition` });
    const ld = { '@type': 'Product', name: 'Bit set', offers: [offer(216, 'Refurbished'), offer(249, 'New')] };
    const html = `<html><script type="application/ld+json">${JSON.stringify(ld)}</script></html>`;
    await submitBrowserResult(claimed.job_id, { html, finalUrl: HD_URL, httpStatus: 200 }, T10 + MIN);
    expect(getTrackerUrlById(sellerId)!.last_price).toBe(price);
  });

  it('a 404 page counts as the listing being gone, as on the server path', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    await submitBrowserResult(claimed.job_id, { html: '<html><title>Not found</title></html>', finalUrl: HD_URL, httpStatus: 404 }, T10 + MIN);
    expect(getTrackerUrlById(sellerId)!.failure_kind).toBe('listing_gone');
  });

  it('a human check waits for the admin, pings once, then resumes when solved', async () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    setSetting('ntfy_url', 'https://ntfy.example/made-up-topic', admin);
    const sellerId = seedSeller(admin);
    const claimed = claimNow();

    const first = await submitBrowserResult(claimed.job_id, { html: CHALLENGE_HTML, finalUrl: HD_URL }, T10 + MIN);
    expect(first).toEqual({ verdict: 'challenge', keep_tab: true });
    expect(getBrowserJob(claimed.job_id)!.state).toBe('waiting_human');
    const waiting = getTrackerUrlById(sellerId)!;
    expect(waiting.last_error).toBe('Waiting for you to verify homedepot.com in the patient browser.');
    expect(waiting.consecutive_failures).toBe(0);
    // Shown as a note, not an error, on the dashboard.
    expect(getAllTrackers(admin)[0].errored_seller_count).toBe(0);

    await vi.waitFor(() => expect(sendNtfyDigest).toHaveBeenCalledTimes(1));
    expect(vi.mocked(sendNtfyDigest).mock.calls[0][0]).toBe('Verify homedepot.com for Price Tracker');
    expect(vi.mocked(sendNtfyDigest).mock.calls[0][4]).toBe('http://box.example:6080/vnc.html');

    // The box re-posts the tab while Andy works on it: no second ping.
    expect((await submitBrowserResult(claimed.job_id, { html: CHALLENGE_HTML, finalUrl: HD_URL }, T10 + 2 * MIN)).verdict).toBe('challenge');
    expect(await sendDueVerifyPings(T10 + 3 * MIN)).toBe(0);
    expect(sendNtfyDigest).toHaveBeenCalledTimes(1);

    // Solved: the tab now shows the product.
    const solved = await submitBrowserResult(claimed.job_id, { html: HD_HTML, finalUrl: HD_URL }, T10 + 10 * MIN);
    expect(solved.verdict).toBe('ok');
    const seller = getTrackerUrlById(sellerId)!;
    expect(seller.last_price).toBe(42.97);
    expect(seller.last_error).toBeNull();
  });

  it('while a human check waits, that host gets no more loads', async () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    seedSeller(admin);
    seedSeller(admin, 'https://www.homedepot.com/p/Other/100000002');
    const claimed = claimNow();
    await submitBrowserResult(claimed.job_id, { html: CHALLENGE_HTML, finalUrl: HD_URL }, T10 + MIN);
    expect(claimBrowserJob(T10 + HOUR, zero)).toBeNull();
  });

  it('an unsolved check gives up after the wait and says so', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    await submitBrowserResult(claimed.job_id, { html: CHALLENGE_HTML, finalUrl: HD_URL }, T10 + MIN);
    expireBrowserJobs(T10 + MIN + 6 * HOUR);
    expect(getBrowserJob(claimed.job_id)!.state).toBe('failed');
    expect(getTrackerUrlById(sellerId)!.last_error).toBe(
      "homedepot.com asked for a human check that wasn't completed; the patient browser tries again on its next daily check.",
    );
  });

  it('no ping at night; the morning tick sends it', async () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    setSetting('ntfy_url', 'https://ntfy.example/made-up-topic', admin);
    seedSeller(admin);
    const claimed = claimNow(T10 + 11 * HOUR); // 21:00
    getDb().prepare(`UPDATE browser_jobs SET state = 'waiting_human', challenge_at_ms = ? WHERE id = ?`).run(T10 + 11 * HOUR, claimed.job_id);
    expect(await sendDueVerifyPings(T10 + 13 * HOUR)).toBe(0); // 23:00
    expect(await sendDueVerifyPings(T10 + 22.5 * HOUR)).toBe(1); // 08:30 next day
  });

  it('no ping for a waiting check whose owner is paused or deactivated', async () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    setSetting('ntfy_url', 'https://ntfy.example/made-up-topic', admin);
    seedSeller(admin);
    const claimed = claimNow(T10 + 11 * HOUR); // 21:00
    getDb().prepare(`UPDATE browser_jobs SET state = 'waiting_human', challenge_at_ms = ? WHERE id = ?`).run(T10 + 11 * HOUR, claimed.job_id);
    const setUser = (sql: string) => getDb().prepare(`UPDATE users SET ${sql} WHERE id = ?`).run(admin);
    setUser(`paused_at = '2026-12-14 03:00:00', paused_reason = 'inactive'`);
    expect(await sendDueVerifyPings(T10 + 22.5 * HOUR)).toBe(0);
    setUser('paused_at = NULL, paused_reason = NULL, is_active = 0');
    expect(await sendDueVerifyPings(T10 + 22.5 * HOUR)).toBe(0);
    setUser('is_active = 1');
    expect(await sendDueVerifyPings(T10 + 22.5 * HOUR)).toBe(1);
  });

  it('an outright denial pauses the host on a growing backoff', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();

    const res = await submitBrowserResult(claimed.job_id, { html: AKAMAI_DENIED_HTML, finalUrl: HD_URL, httpStatus: 403 }, T10 + MIN);

    expect(res).toEqual({ verdict: 'denied', keep_tab: false });
    expect(getBrowserJob(claimed.job_id)!.state).toBe('failed');
    expect(getTrackerUrlById(sellerId)!.last_error).toBe('homedepot.com turned the patient browser away too; it tries again in 1 day.');
    expect(getTrackerUrlById(sellerId)!.consecutive_failures).toBe(0);
    expect(browserBoxStatus(T10 + MIN).paused_hosts).toEqual([
      { host: 'homedepot.com', until: new Date(T10 + MIN + 24 * HOUR).toISOString(), deny_step: 1 },
    ]);
  });

  it('takes a page that was out when the feature was turned off', async () => {
    enable();
    const store = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, zero);
    const job = claimBrowserJob(T10, zero)!;
    delete process.env.BROWSER_BOX_ENABLED;
    expect(await submitBrowserResult(job.job_id, { html: HD_HTML, finalUrl: HD_URL, httpStatus: 200 }, T10 + MIN)).toEqual({ verdict: 'ok', keep_tab: false });
    expect(getTrackerUrlById(store)!.last_price).not.toBeNull();
  });

  it('refuses results for a job that is not out', async () => {
    enable();
    seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, half);
    const queued = getDb().prepare('SELECT id FROM browser_jobs').get() as { id: number };
    await expect(submitBrowserResult(queued.id, { html: HD_HTML, finalUrl: HD_URL }, T10)).rejects.toBeInstanceOf(BrowserJobStateError);
  });
});

describe('Check Now on a box seller', () => {
  it('asks the box instead of loading the page on the server', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, half); // planned for 16:00
    await enqueueSellerCheck(sellerId, true);
    const job = jobsFor(sellerId)[0];
    expect(job.not_before_ms).toBeLessThanOrEqual(Date.now());
    expect(getTrackerUrlById(sellerId)!.last_checked_at).toBeNull(); // nothing loaded
  });

  it('routes a just-added seller to the box instead of loading it on the server', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    expect(getTrackerUrlById(sellerId)!.fetch_via).toBe('server'); // no tick yet

    await enqueueSellerCheck(sellerId, true);

    const seller = getTrackerUrlById(sellerId)!;
    expect(seller.fetch_via).toBe('browser_box');
    expect(seller.status).toBe('active');
    expect(seller.last_checked_at).toBeNull();
    const job = getDb().prepare('SELECT state, manual FROM browser_jobs WHERE tracker_url_id = ?').get(sellerId);
    expect(job).toEqual({ state: 'queued', manual: 1 });
  });

  it("the check that comes with adding a store isn't one by hand, so a failure counts", async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    expect(await enqueueSellerCheck(sellerId, true, { counts: true })).toBe('asked');
    getDb().prepare('UPDATE browser_jobs SET not_before_ms = 0').run(); // stamped with the real clock
    const claimed = claimBrowserJob(T10, zero)!;
    await submitBrowserResult(claimed.job_id, { html: '<html><title>Bits</title><body>no price</body></html>', finalUrl: HD_URL }, T10 + MIN);
    expect(getTrackerUrlById(sellerId)!.consecutive_failures).toBe(1);
  });

  it('a failed Check Now changes nothing about the store', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, zero);
    getDb().prepare(
      `UPDATE tracker_urls SET status = 'dormant', dormant_step = 1, consecutive_failures = 3, next_retry_at = '2099-01-01 00:00:00' WHERE id = ?`,
    ).run(sellerId);
    getDb().prepare('DELETE FROM browser_jobs').run();
    const before = getTrackerUrlById(sellerId);
    await enqueueSellerCheck(sellerId, true);
    getDb().prepare('UPDATE browser_jobs SET not_before_ms = 0').run(); // stamped with the real clock
    const claimed = claimBrowserJob(T10, zero)!;

    await submitBrowserResult(claimed.job_id, { html: '<html><title>Bits</title><body>no price</body></html>', finalUrl: HD_URL }, T10 + MIN);

    expect(getTrackerUrlById(sellerId)).toEqual(before);
  });
});

describe('Check Now while the box holds the job', () => {
  it('leaves the job as it is, and it stays a scheduled one: a failure counts', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    await enqueueSellerCheck(sellerId, true);
    const job = getDb().prepare('SELECT state, manual, not_before_ms FROM browser_jobs WHERE id = ?').get(claimed.job_id);
    expect(job).toMatchObject({ state: 'claimed', manual: 2 });
    await submitBrowserResult(claimed.job_id, { html: '<html><title>Bits</title><body>no price</body></html>', finalUrl: HD_URL }, T10 + MIN);
    expect(getTrackerUrlById(sellerId)).toMatchObject({ consecutive_failures: 1, failure_kind: 'no_price' });
  });

  it.each([[true, 1], [false, 0]])('a price alert goes out in spite of the cooldown only if someone asked (%s)', async (asked, sent) => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    setSetting('ntfy_url', 'https://ntfy.example/made-up', admin);
    const sellerId = seedSeller(admin);
    getDb().prepare('UPDATE trackers SET threshold_price = 50').run();
    addNotification(getTrackerUrlById(sellerId)!.tracker_id, 45, 50, 'ntfy', sellerId);
    const claimed = claimNow();
    if (asked) await enqueueSellerCheck(sellerId, true);
    await submitBrowserResult(claimed.job_id, { html: HD_HTML, finalUrl: HD_URL }, T10 + MIN);
    expect(getTrackerUrlById(sellerId)!.last_price).toBe(42.97);
    expect(vi.mocked(sendNtfyPriceAlert)).toHaveBeenCalledTimes(sent);
  });

  it('a job still waiting its turn becomes one by hand: a failure is not counted, and the next scheduled one is planned as usual', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, half); // planned for later today
    await enqueueSellerCheck(sellerId, true);
    getDb().prepare('UPDATE browser_jobs SET not_before_ms = 0').run(); // stamped with the real clock
    const claimed = claimBrowserJob(T10, zero)!;
    // Asked again while it runs: still by hand.
    await enqueueSellerCheck(sellerId, true);
    await submitBrowserResult(claimed.job_id, { html: '<html><title>Bits</title><body>no price</body></html>', finalUrl: HD_URL }, T10 + MIN);
    expect(getTrackerUrlById(sellerId)).toMatchObject({ status: 'active', consecutive_failures: 0, last_error: "The last check you asked for didn't work." });
    browserBoxTick(T10 + 2 * MIN, half);
    const next = getDb().prepare("SELECT manual, not_before_ms FROM browser_jobs WHERE tracker_url_id = ? AND state = 'queued'").get(sellerId) as { manual: number; not_before_ms: number };
    expect(next.manual).toBe(0);
    // Tomorrow: the page was loaded today.
    expect(next.not_before_ms).toBeGreaterThan(T10 + 12 * 60 * MIN);
  });

  it('a routing failure is a rejected check, not a throw', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    getDb().exec(`CREATE TRIGGER no_route BEFORE UPDATE OF fetch_via ON tracker_urls BEGIN SELECT RAISE(ABORT, 'made-up failure'); END`);
    let thrown = false;
    let p: Promise<unknown> | undefined;
    try {
      p = enqueueSellerCheck(sellerId, false);
    } catch {
      thrown = true;
    }
    expect(thrown).toBe(false);
    await expect(p).rejects.toThrow('made-up failure');
  });
});

describe('routing repairs and fresh starts', () => {
  it('a box seller a server check left blocked is made active again', () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    browserBoxTick(T10, half);
    getDb().prepare(`UPDATE tracker_urls SET status = 'blocked', last_error = 'blocked' WHERE id = ?`).run(sellerId);

    browserBoxTick(T10 + MIN, half);

    expect(getTrackerUrlById(sellerId)!.status).toBe('active');
    expect(getTrackerUrlById(sellerId)!.last_error).toBeNull();
  });

  it("a seller the server had put to sleep starts fresh on the box", () => {
    enable({ BROWSER_BOX_HOSTS: 'store.example' });
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'), 'https://store.example/p/1');
    getDb().prepare(
      `UPDATE tracker_urls SET status = 'dormant', dormant_step = 3, consecutive_failures = 5,
         next_retry_at = '2099-01-01 00:00:00', failure_kind = 'captcha', last_error = 'x' WHERE id = ?`,
    ).run(sellerId);

    browserBoxTick(T10, half);

    const seller = getTrackerUrlById(sellerId)!;
    expect(seller).toMatchObject({ fetch_via: 'browser_box', status: 'active', dormant_step: 0, consecutive_failures: 0, next_retry_at: null, failure_kind: null, last_error: null });
    expect(jobsFor(sellerId)).toHaveLength(1);
  });
});

describe('counting page loads', () => {
  it('a retried job counts against the host cap each time it loads', () => {
    enable({ BROWSER_BOX_HOST_DAILY_CAP: '2', BROWSER_BOX_HOST_GAP_MIN: '1', BROWSER_BOX_MIN_GAP_MIN: '1', BROWSER_BOX_GAP_JITTER_MIN: '1' });
    const admin = seedUser('admin', 'a@example.com');
    seedSeller(admin);
    seedSeller(admin, 'https://www.homedepot.com/p/Other/100000002');
    const first = claimNow();
    abandonBrowserJob(first.job_id, 'tab crashed', T10 + MIN);
    getDb().prepare('UPDATE browser_jobs SET not_before_ms = 0').run();
    const second = claimBrowserJob(T10 + 5 * MIN, zero)!;
    expect(second).not.toBeNull();
    abandonBrowserJob(second.job_id, 'tab crashed', T10 + 6 * MIN);
    getDb().prepare('UPDATE browser_jobs SET not_before_ms = 0').run();
    expect(claimBrowserJob(T10 + 10 * MIN, zero)).toBeNull(); // 2 loads today already
  });

  it('a human check left waiting past midnight still leaves the new day its check', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const at2130 = T10 + 11.5 * HOUR;
    browserBoxTick(T10, zero);
    getDb().prepare('UPDATE browser_jobs SET not_before_ms = 0').run();
    const claimed = claimBrowserJob(at2130, zero)!;
    await submitBrowserResult(claimed.job_id, { html: CHALLENGE_HTML, finalUrl: HD_URL }, at2130 + MIN);
    const at0330 = at2130 + 6 * HOUR + 2 * MIN;
    browserBoxTick(at0330, zero); // expires the check and plans the next

    const next = jobsFor(sellerId).at(-1)!;
    expect(next.state).toBe('queued');
    expect(next.not_before_ms).toBe(T10 - 2 * HOUR + 24 * HOUR); // 08:00 the same (new) day
  });
});

describe('classifyBoxPage', () => {
  it('reads challenges from the known vendors', () => {
    expect(classifyBoxPage(CHALLENGE_HTML, HD_URL)).toBe('challenge');
    expect(classifyBoxPage('<html><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe></html>', HD_URL)).toBe('challenge');
    expect(classifyBoxPage('<div id="px-captcha"></div>', HD_URL)).toBe('challenge');
    expect(classifyBoxPage('<div id="sec-if-cpt-container"></div>', HD_URL)).toBe('challenge');
  });

  it('reads Akamai denials and bare 403s as denied, product pages as ok', () => {
    expect(classifyBoxPage(AKAMAI_DENIED_HTML, HD_URL)).toBe('denied');
    expect(classifyBoxPage('<html><title>Forbidden</title></html>', HD_URL, 403)).toBe('denied');
    expect(classifyBoxPage(HD_HTML, HD_URL, 200)).toBe('ok');
    expect(classifyBoxPage(HD_HTML, HD_URL)).toBe('ok');
  });
});

describe('a denial says what the page was', () => {
  function denialLog(warn: ReturnType<typeof vi.spyOn>) {
    const call = warn.mock.calls.find(c => c[1] === 'Patient browser was denied by the store');
    if (!call) throw new Error('no denial logged');
    return call[0] as Record<string, unknown>;
  }

  it("Akamai's edge page: its title and reference marker, the size and final host, never the page", async () => {
    enable();
    seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    const warn = vi.spyOn(logger, 'warn');
    await submitBrowserResult(claimed.job_id, { html: AKAMAI_DENIED_HTML, finalUrl: HD_URL, httpStatus: 403 }, T10 + MIN);
    const ctx = denialLog(warn);
    expect(ctx).toMatchObject({
      httpStatus: 403,
      pageTitle: 'Access Denied',
      edgeReference: true,
      htmlLength: AKAMAI_DENIED_HTML.length,
      finalHost: 'www.homedepot.com',
    });
    expect(JSON.stringify(ctx)).not.toContain('edgesuite');
    expect(JSON.stringify(ctx)).not.toContain('18.0000');
    warn.mockRestore();
  });

  it('a bare 403 from somewhere else reads differently', async () => {
    enable();
    seedSeller(seedUser('admin', 'a@example.com'));
    const claimed = claimNow();
    const warn = vi.spyOn(logger, 'warn');
    const html = `<html><head><title>\n    ${'Forbidden\n  '.repeat(30)}</title></head><body>no</body></html>`;
    await submitBrowserResult(claimed.job_id, { html, finalUrl: 'https://login.example/blocked?next=secret-path', httpStatus: 403 }, T10 + MIN);
    const ctx = denialLog(warn);
    expect(ctx).toMatchObject({ edgeReference: false, htmlLength: html.length, finalHost: 'login.example' });
    expect((ctx.pageTitle as string).length).toBeLessThanOrEqual(100);
    expect(ctx.pageTitle as string).toMatch(/^Forbidden Forbidden /); // whitespace collapsed
    expect(JSON.stringify(ctx)).not.toContain('secret-path');
    expect(JSON.stringify(ctx)).not.toContain('<body>');
    warn.mockRestore();
  });
});

describe('resuming a paused store', () => {
  it('lifts the pause and its note now, but a repeat denial still steps up the backoff', async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const first = claimNow();
    await submitBrowserResult(first.job_id, { html: AKAMAI_DENIED_HTML, finalUrl: HD_URL, httpStatus: 403 }, T10 + MIN);

    expect(resumeBrowserBoxHost('homedepot.com', T10 + 30 * MIN)).toBe(true);
    expect(browserBoxStatus(T10 + 30 * MIN).paused_hosts).toEqual([]);
    expect(getTrackerUrlById(sellerId)!.last_error).toBeNull();

    // Check Now after resuming: the box may take it straight away...
    requestBoxCheck(sellerId, T10 + 30 * MIN, true);
    const second = claimBrowserJob(T10 + 30 * MIN, zero);
    expect(second).not.toBeNull();
    // ...and a second denial is step 2 (3 days), not step 1 again.
    await submitBrowserResult(second!.job_id, { html: AKAMAI_DENIED_HTML, finalUrl: HD_URL, httpStatus: 403 }, T10 + 31 * MIN);
    expect(browserBoxStatus(T10 + 31 * MIN).paused_hosts).toEqual([
      { host: 'homedepot.com', until: new Date(T10 + 31 * MIN + 3 * 24 * HOUR).toISOString(), deny_step: 2 },
    ]);
  });

  it('says so when the store is not paused', () => {
    enable();
    expect(resumeBrowserBoxHost('homedepot.com', T10)).toBe(false);
  });

  it("clears every seller's turned-away note, whichever pause it was from, but not a blocked seller's error", () => {
    enable();
    const admin = seedUser('admin', 'a@example.com');
    const a = seedSeller(admin);
    const b = seedSeller(admin, 'https://www.homedepot.com/p/Other-Thing/100000002');
    const c = seedSeller(admin, 'https://www.homedepot.com/p/Third-Thing/100000003');
    browserBoxTick(T10, half); // all three onto the box
    const note = (sellerId: number, text: string, extra = '') =>
      getDb().prepare(`UPDATE tracker_urls SET last_error = ?${extra} WHERE id = ?`).run(text, sellerId);
    note(a, 'homedepot.com turned the patient browser away too; it tries again in 1 day.');
    note(b, 'homedepot.com turned the patient browser away too; it tries again in 3 days.');
    note(c, 'homedepot.com turned the patient browser away too; it tries again in 3 days.', ", status = 'blocked'");
    getDb().prepare(
      'INSERT INTO browser_box_hosts (host, paused_until_ms, deny_step, last_ping_day) VALUES (?, ?, 2, NULL)',
    ).run('homedepot.com', T10 + 3 * 24 * HOUR);

    expect(resumeBrowserBoxHost('homedepot.com', T10 + HOUR)).toBe(true);
    expect(getTrackerUrlById(a)!.last_error).toBeNull();
    expect(getTrackerUrlById(b)!.last_error).toBeNull();
    expect(getTrackerUrlById(c)!.last_error).not.toBeNull(); // a blocked seller's message is a real error
  });

  it("leaves a seller's other notes alone", async () => {
    enable();
    const sellerId = seedSeller(seedUser('admin', 'a@example.com'));
    const first = claimNow();
    await submitBrowserResult(first.job_id, { html: AKAMAI_DENIED_HTML, finalUrl: HD_URL, httpStatus: 403 }, T10 + MIN);
    getDb().prepare('UPDATE tracker_urls SET last_error = ? WHERE id = ?').run('Some other note', sellerId);
    resumeBrowserBoxHost('homedepot.com', T10 + 30 * MIN);
    expect(getTrackerUrlById(sellerId)!.last_error).toBe('Some other note');
  });
});
