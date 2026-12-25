/**
 * The patient browser: a separate box running a real, headful Chromium with a
 * persistent profile, for stores that turn the server away (Home Depot first).
 *
 * The box pulls one job at a time from the API in routes/browser-box.ts, loads
 * the page like a person would, and posts the rendered HTML back. Everything
 * else happens here, on the server:
 *
 *   - routing: an admin's sellers on opted-in hosts are checked by the box
 *     (tracker_urls.fetch_via = 'browser_box'), never by the server;
 *   - planning: one job per seller per local day, at a random daytime minute;
 *   - pacing at claim time: one page at a time, a randomized gap between
 *     pages, a daily budget, and per-host spacing and daily caps;
 *   - verdicts on what the box saw: a normal page is extracted by the same
 *     pipeline as server loads (checkTrackerUrl + extractFromHtml); a human
 *     check parks the job until Andy solves it in the box's remote view (one
 *     ntfy ping per host per day, daytime only); a hard denial pauses the
 *     host on a 1/3/7-day backoff.
 *
 * Off unless BROWSER_BOX_ENABLED=true. Settings are read from the
 * environment on each call (browserBoxSettings), like the Shopify pool's.
 * Times are epoch ms; "day" and the daytime window are in BROWSER_BOX_TZ.
 */
import { getDb } from '../db/connection.js';
import {
  getTrackerUrlById,
  updateTrackerUrl,
  refreshTrackerAggregates,
  getSetting,
  OWNER_RUNS_SQL,
} from '../db/queries.js';
import type { TrackerUrl } from '../db/queries.js';
import { extractFromHtml } from '../scraper/extractor.js';
import { httpErrorFor, isBotCheckPage } from '../scraper/browser.js';
import { isShopifyHost } from '../scraper/shopify-pool.js';
import { plainTitle } from '../scraper/strategies/page-scan.js';
import { isBlockedRetailerHost, RETAILER_BLOCKED_ERROR_MESSAGE } from '../scraper/blocked-retailers.js';
import { sendNtfyDigest } from '../notifications/ntfy.js';
import { checkTrackerUrl } from './cron.js';
import { logger } from '../logger.js';
import { policyForUser, withEgressPolicy } from '../net/egress.js';
import { isPrivateItem, publicItemSql } from '../db/private-items.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LEASE_MS = 10 * MINUTE;
/** A job the box gave back (or whose lease ran out) is retried after this. */
const RETRY_AFTER_MS = 30 * MINUTE;
const MAX_ATTEMPTS = 3;
const DENY_BACKOFF_DAYS = [1, 3, 7] as const;

export interface BrowserBoxSettings {
  enabled: boolean;
  /** sha256 (hex) of the box's bearer token. */
  tokenSha256: string;
  /** When set, the API only answers this source address. */
  allowedIp: string;
  /** Opted-in hosts, lowercase, without www. */
  hosts: ReadonlySet<string>;
  /** The remote view's address, used as the ping's click target. */
  viewUrl: string;
  dailyBudget: number;
  hostDailyCap: number;
  minGapMs: number;
  gapJitterMs: number;
  hostGapMs: number;
  windowStartHour: number;
  windowEndHour: number;
  timeZone: string;
  challengeWaitMs: number;
}

const warned = new Set<string>();
function warnOnce(key: string, msg: string, ctx: Record<string, unknown>): void {
  if (warned.has(key)) return;
  warned.add(key);
  logger.warn(ctx, msg);
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  warnOnce(name, 'Ignoring invalid patient-browser setting; using the default', { name, value: raw, fallback });
  return fallback;
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function browserBoxSettings(env: NodeJS.ProcessEnv = process.env): BrowserBoxSettings {
  const tokenSha256 = (env.BROWSER_BOX_TOKEN_SHA256 || '').trim().toLowerCase();
  const rawEnabled = env.BROWSER_BOX_ENABLED;
  let enabled = rawEnabled === 'true';
  if (rawEnabled !== undefined && rawEnabled !== '' && rawEnabled !== 'true' && rawEnabled !== 'false') {
    // Anything else would leave it silently off.
    warnOnce('BROWSER_BOX_ENABLED', 'Ignoring invalid patient-browser setting; staying off', {
      name: 'BROWSER_BOX_ENABLED', value: rawEnabled, expected: 'true or false',
    });
  }
  if (enabled && !/^[0-9a-f]{64}$/.test(tokenSha256)) {
    warnOnce('BROWSER_BOX_TOKEN_SHA256', 'Patient browser is enabled but BROWSER_BOX_TOKEN_SHA256 is not a sha256 hex digest; staying off', {});
    enabled = false;
  }
  let windowStartHour = 8;
  let windowEndHour = 22;
  const win = env.BROWSER_BOX_WINDOW;
  if (win) {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(win.trim());
    if (m && Number(m[1]) < Number(m[2]) && Number(m[2]) <= 24) {
      windowStartHour = Number(m[1]);
      windowEndHour = Number(m[2]);
    } else {
      warnOnce('BROWSER_BOX_WINDOW', 'Ignoring invalid patient-browser setting; using the default', { name: 'BROWSER_BOX_WINDOW', value: win, fallback: '8-22' });
    }
  }
  let timeZone = env.BROWSER_BOX_TZ || 'America/Chicago';
  if (!validTimeZone(timeZone)) {
    warnOnce('BROWSER_BOX_TZ', 'Ignoring invalid patient-browser setting; using the default', { name: 'BROWSER_BOX_TZ', value: timeZone, fallback: 'America/Chicago' });
    timeZone = 'America/Chicago';
  }
  const entries = (env.BROWSER_BOX_HOSTS || '').split(',').map(h => h.trim()).filter(h => h !== '');
  // Host names only: a URL, path, port or user@ would never match a seller's host.
  const ignored = entries.filter(h => /[:/@]/.test(h));
  if (ignored.length) {
    warnOnce('BROWSER_BOX_HOSTS', 'Ignoring patient-browser host entries that are not bare host names (e.g. store.example)', {
      // Log only what follows the last '@', so a pasted user:password@ never reaches the log.
      name: 'BROWSER_BOX_HOSTS', ignored: ignored.map(h => h.slice(h.lastIndexOf('@') + 1)),
    });
  }
  // normalizeHost can leave '' (from "www."), which would match every unparseable seller URL.
  const hosts = new Set(entries.filter(h => !ignored.includes(h)).map(normalizeHost).filter(h => h !== ''));
  return {
    enabled,
    tokenSha256,
    allowedIp: (env.BROWSER_BOX_ALLOWED_IP || '').trim(),
    hosts,
    viewUrl: (env.BROWSER_BOX_VIEW_URL || '').trim(),
    dailyBudget: positiveInt(env, 'BROWSER_BOX_DAILY_BUDGET', 60),
    hostDailyCap: positiveInt(env, 'BROWSER_BOX_HOST_DAILY_CAP', 12),
    minGapMs: positiveInt(env, 'BROWSER_BOX_MIN_GAP_MIN', 3) * MINUTE,
    gapJitterMs: positiveInt(env, 'BROWSER_BOX_GAP_JITTER_MIN', 4) * MINUTE,
    hostGapMs: positiveInt(env, 'BROWSER_BOX_HOST_GAP_MIN', 20) * MINUTE,
    windowStartHour,
    windowEndHour,
    timeZone,
    challengeWaitMs: positiveInt(env, 'BROWSER_BOX_CHALLENGE_WAIT_HOURS', 6) * HOUR,
  };
}

/** Once at startup: whether the patient browser is on, and for which hosts.
 *  No secrets (the token hash and addresses are only reported as set). */
export function logBrowserBoxSettings(env: NodeJS.ProcessEnv = process.env): void {
  const s = browserBoxSettings(env);
  logger.info({
    enabled: s.enabled,
    hosts: [...s.hosts].sort(),
    window: `${s.windowStartHour}-${s.windowEndHour}`,
    timeZone: s.timeZone,
    allowedIp: s.allowedIp ? 'set' : 'not set',
    viewUrl: s.viewUrl ? 'set' : 'not set',
  }, 'Patient browser settings');
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

/** The seller URL's host, lowercase, without www; '' for a bad URL. */
export function hostOf(url: string): string {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Local time

interface LocalClock {
  /** YYYY-MM-DD in the box's time zone. */
  day: string;
  /** Minutes since local midnight. */
  minutes: number;
}

function localClock(ms: number, timeZone: string): LocalClock {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(ms);
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? '00';
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

/** Epoch ms of the current local minute's start, minus the minutes since midnight. */
function localMidnight(now: number, s: BrowserBoxSettings): number {
  return now - (now % MINUTE) - localClock(now, s.timeZone).minutes * MINUTE;
}

export function inDaytimeWindow(now: number, s: BrowserBoxSettings): boolean {
  const { minutes } = localClock(now, s.timeZone);
  return minutes >= s.windowStartHour * 60 && minutes < s.windowEndHour * 60;
}

/**
 * A random moment in the next daytime window with at least an hour left:
 * today's if `today` is allowed and there's time, otherwise tomorrow's.
 * (Across a DST change the window can be off by an hour for that day.)
 */
function randomWindowTime(now: number, s: BrowserBoxSettings, rand: () => number, allowToday: boolean): number {
  const midnight = localMidnight(now, s);
  const todayStart = midnight + s.windowStartHour * HOUR;
  const todayEnd = midnight + s.windowEndHour * HOUR;
  let from: number;
  let to: number;
  if (allowToday && todayEnd - Math.max(now, todayStart) >= HOUR) {
    from = Math.max(now, todayStart);
    to = todayEnd;
  } else {
    from = todayStart + DAY;
    to = todayEnd + DAY;
  }
  return Math.floor(from + rand() * (to - from));
}

// ---------------------------------------------------------------------------
// Small key/value state

function getState(key: string): number | null {
  const row = getDb().prepare('SELECT value FROM browser_box_state WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? Number(row.value) : null;
}

function setState(key: string, value: number): void {
  getDb().prepare(
    `INSERT INTO browser_box_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, String(value));
}

/** Record that the box was heard from (claim, heartbeat, result). */
export function noteBoxSeen(now: number): void {
  setState('last_seen_ms', now);
}

interface HostRow {
  host: string;
  paused_until_ms: number;
  deny_step: number;
  last_ping_day: string | null;
}

function hostRow(host: string): HostRow {
  const row = getDb().prepare('SELECT * FROM browser_box_hosts WHERE host = ?').get(host) as HostRow | undefined;
  return row ?? { host, paused_until_ms: 0, deny_step: 0, last_ping_day: null };
}

function saveHostRow(row: HostRow): void {
  getDb().prepare(
    `INSERT INTO browser_box_hosts (host, paused_until_ms, deny_step, last_ping_day)
     VALUES (@host, @paused_until_ms, @deny_step, @last_ping_day)
     ON CONFLICT(host) DO UPDATE SET paused_until_ms = excluded.paused_until_ms,
       deny_step = excluded.deny_step, last_ping_day = excluded.last_ping_day`,
  ).run(row);
}

// ---------------------------------------------------------------------------
// Jobs

export interface BrowserJob {
  id: number;
  tracker_url_id: number;
  host: string;
  state: 'queued' | 'claimed' | 'waiting_human' | 'done' | 'failed';
  not_before_ms: number;
  attempts: number;
  claimed_at_ms: number | null;
  lease_expires_at_ms: number | null;
  challenge_at_ms: number | null;
  last_verdict: string | null;
  manual: number;
  created_at_ms: number;
  updated_at_ms: number;
  finished_at_ms: number | null;
}

export function getBrowserJob(id: number): BrowserJob | undefined {
  return getDb().prepare('SELECT * FROM browser_jobs WHERE id = ?').get(id) as BrowserJob | undefined;
}

function openJobFor(sellerId: number): BrowserJob | undefined {
  return getDb().prepare(
    `SELECT * FROM browser_jobs WHERE tracker_url_id = ? AND state IN ('queued','claimed','waiting_human')`,
  ).get(sellerId) as BrowserJob | undefined;
}

function finishJob(id: number, state: 'done' | 'failed', verdict: string, now: number): void {
  getDb().prepare(
    `UPDATE browser_jobs SET state = ?, last_verdict = ?, lease_expires_at_ms = NULL,
       finished_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
  ).run(state, verdict, now, now, id);
}

// ---------------------------------------------------------------------------
// Routing

interface RoutingRow {
  id: number;
  tracker_id: number;
  url: string;
  status: TrackerUrl['status'];
  fetch_via: TrackerUrl['fetch_via'];
  role: string | null;
  app_key_id: number | null;
}

const ROUTING_SELECT = `
  SELECT tu.id, tu.tracker_id, tu.url, tu.status, tu.fetch_via, u.role, t.app_key_id
  FROM tracker_urls tu
  JOIN trackers t ON t.id = tu.tracker_id
  LEFT JOIN users u ON u.id = t.user_id`;

/** The box checks a seller when the feature is on, the tracker is an admin's
 *  own and not one another app added (the box has no rule on addresses),
 *  the host is opted in, and it isn't a Shopify store (those
 *  keep the product-JSON pool). */
function wantsBox(row: RoutingRow, s: BrowserBoxSettings): boolean {
  return !isPrivateItem(row) && boxReadsUrl(row.url, row.role, s);
}

/** Whether a seller at this URL, on a tracker of a user with this role,
 *  would be read by the patient browser (the routing rule above). */
export function boxReadsUrl(url: string, role: string | null | undefined, s: BrowserBoxSettings = browserBoxSettings()): boolean {
  const host = hostOf(url);
  return s.enabled && role === 'admin' && s.hosts.has(host) && !isShopifyHost(host);
}

/**
 * Put one seller on the path it should be on. Onto the box: a fresh start,
 * since the server's failures, dormant backoff and "blocked" parking were
 * about the server being turned away. A box seller that a server check left
 * 'blocked' (one already running when it was routed) is repaired the same
 * way. Off the box: back to the server path, re-parked if its host is a
 * known blocker, and its open job cancelled. Returns the change made.
 */
function applyRoute(row: RoutingRow, s: BrowserBoxSettings, now: number): 'to_box' | 'to_server' | 'repaired' | null {
  const box = wantsBox(row, s);
  const freshStart = {
    status: 'active', last_error: null, failure_kind: null,
    consecutive_failures: 0, dormant_step: 0, next_retry_at: null,
  } as const;
  if (box && (row.fetch_via === 'server' || row.status === 'blocked')) {
    const change = row.fetch_via === 'server' ? 'to_box' : 'repaired';
    updateTrackerUrl(row.id, { fetch_via: 'browser_box', ...freshStart });
    refreshTrackerAggregates(row.tracker_id);
    return change;
  }
  if (!box && row.fetch_via === 'browser_box') {
    updateTrackerUrl(row.id, {
      fetch_via: 'server',
      ...(isBlockedRetailerHost(row.url)
        ? { status: 'blocked', last_error: RETAILER_BLOCKED_ERROR_MESSAGE, failure_kind: 'blocked', consecutive_failures: 0 }
        : {}),
    });
    const open = openJobFor(row.id);
    if (open) finishJob(open.id, 'failed', 'unrouted', now);
    refreshTrackerAggregates(row.tracker_id);
    return 'to_server';
  }
  return null;
}

/**
 * True when the box checks this seller. Routes it first, so a seller added
 * a moment ago on an opted-in host goes to the box rather than being loaded
 * by the server before the next tick routes it.
 */
export function routesToBrowserBox(sellerId: number, now: number = Date.now()): boolean {
  const s = browserBoxSettings();
  if (!s.enabled) return false;
  const row = getDb().prepare(`${ROUTING_SELECT} WHERE tu.id = ?`).get(sellerId) as RoutingRow | undefined;
  if (!row) return false;
  applyRoute(row, s, now);
  return wantsBox(row, s);
}

/** Route every seller (only box sellers while the feature is off). */
export function syncBrowserBoxRouting(now: number, s: BrowserBoxSettings = browserBoxSettings()): Record<string, number> {
  const rows = getDb().prepare(
    `${ROUTING_SELECT} ${s.enabled ? '' : "WHERE tu.fetch_via = 'browser_box'"}`,
  ).all() as RoutingRow[];
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const change = applyRoute(row, s, now);
    if (change) counts[change] = (counts[change] ?? 0) + 1;
  }
  if (Object.keys(counts).length) logger.info(counts, 'Patient browser routing updated');
  return counts;
}

// ---------------------------------------------------------------------------
// Planning

/**
 * Give every box seller that has no open job its next one: later today if it
 * hasn't had a check today, otherwise tomorrow, at a random daytime minute.
 * Skips paused or purchased trackers, trackers whose owner is deactivated or
 * paused for inactivity, and dormant sellers until their retry.
 */
export function planBrowserJobs(now: number, rand: () => number = Math.random, s: BrowserBoxSettings = browserBoxSettings()): number {
  if (!s.enabled) return 0;
  const db = getDb();
  const sellers = db.prepare(
    `SELECT tu.id, tu.url, tu.status, tu.next_retry_at,
            (SELECT MAX(at_ms) FROM browser_box_loads l WHERE l.tracker_url_id = tu.id) AS last_load_ms
     FROM tracker_urls tu
     JOIN trackers t ON t.id = tu.tracker_id
     WHERE tu.fetch_via = 'browser_box'
       AND t.status NOT IN ('paused','purchased')
       AND ${OWNER_RUNS_SQL}
       AND NOT EXISTS (SELECT 1 FROM browser_jobs j WHERE j.tracker_url_id = tu.id
                         AND j.state IN ('queued','claimed','waiting_human'))`,
  ).all() as { id: number; url: string; status: string; next_retry_at: string | null; last_load_ms: number | null }[];

  const today = localClock(now, s.timeZone).day;
  const insert = db.prepare(
    `INSERT INTO browser_jobs (tracker_url_id, host, state, not_before_ms, created_at_ms, updated_at_ms)
     VALUES (?, ?, 'queued', ?, ?, ?)`,
  );
  let planned = 0;
  for (const seller of sellers) {
    if (seller.status !== 'active' && seller.status !== 'error' && seller.status !== 'dormant') continue;
    let earliest = now;
    if (seller.status === 'dormant' && seller.next_retry_at) {
      const retryAt = new Date(seller.next_retry_at.replace(' ', 'T') + 'Z').getTime();
      if (Number.isFinite(retryAt) && retryAt > now) earliest = retryAt;
    }
    // "Today" goes by when the page was last loaded, not when its job ended:
    // a human check left waiting past midnight still leaves today's check.
    const checkedToday = seller.last_load_ms !== null && localClock(seller.last_load_ms, s.timeZone).day === today;
    const notBefore = earliest > now
      ? randomWindowTime(earliest, s, rand, true)
      : randomWindowTime(now, s, rand, !checkedToday);
    insert.run(seller.id, hostOf(seller.url), notBefore, now, now);
    planned++;
  }
  if (planned) logger.info({ planned }, 'Patient browser jobs planned');
  return planned;
}

/**
 * browser_jobs.manual: 0 scheduled, 1 asked for by hand, 2 a scheduled one
 * the box already held when someone asked. 1 and 2 bypass the alert
 * cooldown; a failure counts for 0 and 2.
 */
const BY_HAND = 1;
const JOINED = 2;

/**
 * Check Now (and plausibility confirmations) for a box seller: its open
 * queued job becomes due now, or a due job is created. Pacing still applies
 * at claim time, so the result arrives later. `manual` (Check Now) is kept
 * on the job, as BY_HAND or JOINED above, for when it does. The check that
 * comes with adding a store isn't manual here: it counts, and there is no
 * cooldown to bypass yet.
 */
export function requestBoxCheck(sellerId: number, now: number, manual: boolean = false): void {
  const seller = getTrackerUrlById(sellerId);
  if (!seller) return;
  const open = openJobFor(sellerId);
  if (open) {
    // Due sooner, and turned into a check by hand, only while still queued.
    getDb().prepare(
      `UPDATE browser_jobs SET
         not_before_ms = CASE WHEN state = 'queued' THEN MIN(not_before_ms, ?) ELSE not_before_ms END,
         manual = CASE WHEN NOT ? OR manual = ${BY_HAND} THEN manual WHEN state = 'queued' THEN ${BY_HAND} ELSE ${JOINED} END,
         updated_at_ms = ? WHERE id = ?`,
    ).run(now, manual ? 1 : 0, now, open.id);
  } else {
    getDb().prepare(
      `INSERT INTO browser_jobs (tracker_url_id, host, state, not_before_ms, manual, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
    ).run(sellerId, hostOf(seller.url), now, manual ? BY_HAND : 0, now, now);
  }
  logger.info({ trackerUrlId: sellerId, manual }, 'Patient browser check requested');
}

// ---------------------------------------------------------------------------
// Expiry

function waitingNote(host: string): string {
  return `Waiting for you to verify ${host} in the patient browser.`;
}

function unsolvedNote(host: string): string {
  return `${host} asked for a human check that wasn't completed; the patient browser tries again on its next daily check.`;
}

function deniedNotePrefix(host: string): string {
  return `${host} turned the patient browser away too;`;
}

function deniedNote(host: string, days: number): string {
  return `${deniedNotePrefix(host)} it tries again in ${days} day${days === 1 ? '' : 's'}.`;
}

/**
 * Show a note on a seller without counting it as a failure. Like the
 * Shopify deferral note, it never covers a real error or a block message.
 * `replacing` limits it to replacing one of our own notes.
 */
function setSellerNote(sellerId: number, note: string | null, replacing?: string): void {
  const seller = getTrackerUrlById(sellerId);
  if (!seller || seller.consecutive_failures > 0 || seller.status === 'blocked') return;
  if (replacing !== undefined && seller.last_error !== replacing) return;
  updateTrackerUrl(sellerId, { last_error: note });
  refreshTrackerAggregates(seller.tracker_id);
}

/**
 * Claimed jobs whose lease ran out go back to the queue (or fail after
 * MAX_ATTEMPTS); human checks left unsolved past the wait limit fail and the
 * planner tries again tomorrow.
 */
export function expireBrowserJobs(now: number, s: BrowserBoxSettings = browserBoxSettings()): void {
  const db = getDb();
  const lapsed = db.prepare(
    `SELECT * FROM browser_jobs WHERE state = 'claimed' AND lease_expires_at_ms <= ?`,
  ).all(now) as BrowserJob[];
  for (const job of lapsed) {
    if (job.attempts >= MAX_ATTEMPTS) {
      finishJob(job.id, 'failed', 'lease_expired', now);
    } else {
      db.prepare(
        `UPDATE browser_jobs SET state = 'queued', lease_expires_at_ms = NULL, not_before_ms = ?,
           last_verdict = 'lease_expired', updated_at_ms = ? WHERE id = ?`,
      ).run(now + RETRY_AFTER_MS, now, job.id);
    }
    logger.warn({ jobId: job.id, trackerUrlId: job.tracker_url_id, host: job.host, attempts: job.attempts }, 'Patient browser job lease expired');
  }

  const unsolved = db.prepare(
    `SELECT * FROM browser_jobs WHERE state = 'waiting_human' AND challenge_at_ms <= ?`,
  ).all(now - s.challengeWaitMs) as BrowserJob[];
  for (const job of unsolved) {
    finishJob(job.id, 'failed', 'challenge_unsolved', now);
    setSellerNote(job.tracker_url_id, unsolvedNote(job.host), waitingNote(job.host));
    logger.info({ jobId: job.id, trackerUrlId: job.tracker_url_id, host: job.host }, 'Patient browser human check not completed in time');
  }
}

// ---------------------------------------------------------------------------
// Claim

export interface ClaimedJob {
  job_id: number;
  url: string;
  host: string;
  lease_expires_at: string;
}

/**
 * The next page for the box, or null when nothing may be loaded now. Rules,
 * in order: the feature is on; it's daytime; no other page is out (one at a
 * time); the randomized gap since the last page has passed; the day's
 * budget isn't spent. Then the earliest due job whose host isn't paused,
 * isn't waiting on a human check, was last loaded at least the host gap ago,
 * and is under its daily cap. Budget and caps count page loads
 * (browser_box_loads), so a retried job counts each time it loads.
 *
 * A tab left open on a human check doesn't count as "out": the box carries
 * on with other hosts while it waits for Andy (that host gets nothing more).
 */
export function claimBrowserJob(now: number, rand: () => number = Math.random, s: BrowserBoxSettings = browserBoxSettings()): ClaimedJob | null {
  if (!s.enabled) return null;
  noteBoxSeen(now);
  expireBrowserJobs(now, s);
  if (!inDaytimeWindow(now, s)) return null;

  const db = getDb();
  const out = db.prepare(`SELECT COUNT(*) AS n FROM browser_jobs WHERE state = 'claimed'`).get() as { n: number };
  if (out.n > 0) return null;
  const nextClaimAt = getState('next_claim_at_ms');
  if (nextClaimAt !== null && nextClaimAt > now) return null;

  const dayStart = localMidnight(now, s);
  const today = db.prepare('SELECT COUNT(*) AS n FROM browser_box_loads WHERE at_ms >= ?').get(dayStart) as { n: number };
  if (today.n >= s.dailyBudget) return null;

  const due = db.prepare(
    `SELECT j.*, tu.url AS url FROM browser_jobs j
     JOIN tracker_urls tu ON tu.id = j.tracker_url_id
     JOIN trackers t ON t.id = tu.tracker_id
     WHERE j.state = 'queued' AND j.not_before_ms <= ?
       AND tu.fetch_via = 'browser_box' AND t.status NOT IN ('paused','purchased')
       AND ${OWNER_RUNS_SQL} AND ${publicItemSql('t')}
     ORDER BY j.not_before_ms, j.id`,
  ).all(now) as (BrowserJob & { url: string })[];

  const hostStats = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM browser_box_loads WHERE host = @host AND at_ms >= @dayStart) AS today,
       (SELECT MAX(at_ms) FROM browser_box_loads WHERE host = @host) AS last_claim,
       (SELECT COUNT(*) FROM browser_jobs WHERE host = @host AND state = 'waiting_human') AS waiting`,
  );
  const skipped = new Set<string>();
  for (const job of due) {
    if (skipped.has(job.host)) continue;
    const stats = hostStats.get({ host: job.host, dayStart }) as { today: number; last_claim: number | null; waiting: number };
    if (
      hostRow(job.host).paused_until_ms > now ||
      stats.waiting > 0 ||
      stats.today >= s.hostDailyCap ||
      (stats.last_claim !== null && now - stats.last_claim < s.hostGapMs)
    ) {
      skipped.add(job.host);
      continue;
    }
    const leaseUntil = now + LEASE_MS;
    db.prepare(
      `UPDATE browser_jobs SET state = 'claimed', attempts = attempts + 1, claimed_at_ms = ?,
         lease_expires_at_ms = ?, updated_at_ms = ? WHERE id = ?`,
    ).run(now, leaseUntil, now, job.id);
    db.prepare('INSERT INTO browser_box_loads (job_id, tracker_url_id, host, at_ms) VALUES (?, ?, ?, ?)')
      .run(job.id, job.tracker_url_id, job.host, now);
    setState('next_claim_at_ms', now + s.minGapMs + Math.floor(rand() * s.gapJitterMs));
    logger.info({ jobId: job.id, trackerUrlId: job.tracker_url_id, host: job.host }, 'Patient browser job claimed');
    return { job_id: job.id, url: job.url, host: job.host, lease_expires_at: new Date(leaseUntil).toISOString() };
  }
  return null;
}

/** The box is still working on (or holding) a job: extend its lease. */
export function heartbeatBrowserJob(jobId: number, now: number): { lease_expires_at: string } | null {
  noteBoxSeen(now);
  const job = getBrowserJob(jobId);
  if (!job || job.state !== 'claimed') return null;
  const leaseUntil = now + LEASE_MS;
  getDb().prepare('UPDATE browser_jobs SET lease_expires_at_ms = ?, updated_at_ms = ? WHERE id = ?').run(leaseUntil, now, jobId);
  return { lease_expires_at: new Date(leaseUntil).toISOString() };
}

/** The box gives a job back (tab crashed, shutting down): retry later. */
export function abandonBrowserJob(jobId: number, reason: string, now: number): boolean {
  noteBoxSeen(now);
  const job = getBrowserJob(jobId);
  if (!job || (job.state !== 'claimed' && job.state !== 'waiting_human')) return false;
  if (job.attempts >= MAX_ATTEMPTS) {
    finishJob(jobId, 'failed', 'abandoned', now);
  } else {
    getDb().prepare(
      `UPDATE browser_jobs SET state = 'queued', lease_expires_at_ms = NULL, challenge_at_ms = NULL,
         not_before_ms = ?, last_verdict = 'abandoned', updated_at_ms = ? WHERE id = ?`,
    ).run(now + RETRY_AFTER_MS, now, jobId);
  }
  if (job.state === 'waiting_human') {
    setSellerNote(job.tracker_url_id, null, waitingNote(job.host));
  }
  logger.warn({ jobId, trackerUrlId: job.tracker_url_id, host: job.host, reason: reason.slice(0, 200) }, 'Patient browser job abandoned');
  return true;
}

// ---------------------------------------------------------------------------
// Verdicts

export type BoxVerdict = 'ok' | 'challenge' | 'denied';

function pageTitle(html: string): string {
  return plainTitle(html).trim();
}

/** Akamai's edge "Access Denied" page carries one of these. */
function hasEdgeReference(html: string): boolean {
  return /errors\.edgesuite\.net|Reference\s*(?:&#32;)?#/i.test(html);
}

/** What a denied page was, for the log: its title, never its body, and
 *  only the final URL's host (no path or query). */
function denialDetails(html: string, finalUrl: string): Record<string, unknown> {
  let finalHost = '';
  try { finalHost = new URL(finalUrl).hostname; } catch { finalHost = ''; }
  return {
    pageTitle: pageTitle(html).replace(/\s+/g, ' ').slice(0, 100),
    edgeReference: hasEdgeReference(html),
    htmlLength: html.length,
    finalHost,
  };
}

/**
 * What the box saw. 'challenge': a human check Andy can solve (the server's
 * own bot-check detection, plus DataDome, PerimeterX and Akamai challenge
 * markers). 'denied': the store refused outright (Akamai's "Access Denied"
 * page, or a 403/429 that isn't a challenge) - nothing to solve. Anything
 * else goes to extraction, where other HTTP errors (404 etc.) are classified
 * as the server classifies them.
 */
export function classifyBoxPage(html: string, finalUrl: string, httpStatus?: number): BoxVerdict {
  const title = pageTitle(html);
  if (/^access denied$/i.test(title) && hasEdgeReference(html)) {
    return 'denied';
  }
  if (
    isBotCheckPage(html, finalUrl) ||
    /captcha-delivery\.com/i.test(html) ||
    /id=["']px-captcha["']/i.test(html) ||
    /sec-if-cpt-container|\/_sec\/cp_challenge\//i.test(html)
  ) {
    return 'challenge';
  }
  if (httpStatus === 403 || httpStatus === 429) return 'denied';
  return 'ok';
}

export interface BoxResultInput {
  html: string;
  finalUrl: string;
  httpStatus?: number;
}

export class BrowserJobStateError extends Error {}

/**
 * Take what the box loaded for a job. Returns the verdict and whether the
 * box should keep the tab open (a human check waiting for Andy). The box
 * re-posts that tab after each navigation; once it shows the product, the
 * job finishes like any other.
 */
export async function submitBrowserResult(jobId: number, input: BoxResultInput, now: number): Promise<{ verdict: BoxVerdict; keep_tab: boolean }> {
  noteBoxSeen(now);
  const s = browserBoxSettings();
  // A private item an older build sent to the box goes back first, which closes its job.
  const store = getDb().prepare(`${ROUTING_SELECT} JOIN browser_jobs j ON j.tracker_url_id = tu.id WHERE j.id = ?`).get(jobId) as RoutingRow | undefined;
  if (store && isPrivateItem(store)) applyRoute(store, s, now);
  const job = getBrowserJob(jobId);
  if (!job || (job.state !== 'claimed' && job.state !== 'waiting_human')) {
    throw new BrowserJobStateError(`job ${jobId} is not open`);
  }
  const verdict = classifyBoxPage(input.html, input.finalUrl, input.httpStatus);
  const db = getDb();

  if (verdict === 'challenge') {
    if (job.state === 'claimed') {
      db.prepare(
        `UPDATE browser_jobs SET state = 'waiting_human', challenge_at_ms = ?, lease_expires_at_ms = NULL,
           last_verdict = 'challenge', updated_at_ms = ? WHERE id = ?`,
      ).run(now, now, jobId);
      setSellerNote(job.tracker_url_id, waitingNote(job.host));
      logger.info({ jobId, trackerUrlId: job.tracker_url_id, host: job.host }, 'Patient browser hit a human check; waiting for the admin');
      void sendDueVerifyPings(now, s);
    }
    return { verdict, keep_tab: true };
  }

  if (verdict === 'denied') {
    finishJob(jobId, 'failed', 'denied', now);
    const row = hostRow(job.host);
    const step = Math.min(row.deny_step + 1, DENY_BACKOFF_DAYS.length);
    const days = DENY_BACKOFF_DAYS[step - 1];
    saveHostRow({ ...row, deny_step: step, paused_until_ms: now + days * DAY });
    setSellerNote(job.tracker_url_id, deniedNote(job.host, days));
    logger.warn({
      jobId, trackerUrlId: job.tracker_url_id, host: job.host, httpStatus: input.httpStatus, denyStep: step, pausedDays: days,
      ...denialDetails(input.html, input.finalUrl),
    }, 'Patient browser was denied by the store');
    return { verdict, keep_tab: false };
  }

  finishJob(jobId, 'done', 'ok', now);
  const row = hostRow(job.host);
  if (row.deny_step !== 0) saveHostRow({ ...row, deny_step: 0 });
  // TODO(debt): a tracker's own CSS selector (tracker.css_selector) isn't
  // applied to box pages; the server path tries it first. Tracked in
  // tasks/todo.md.
  await checkTrackerUrl(job.tracker_url_id, job.manual !== 0, async seller => {
    if (input.httpStatus !== undefined && input.httpStatus >= 400) {
      const err = httpErrorFor(seller.url, input.httpStatus, {}, input.html);
      if (err) throw err;
    }
    return extractFromHtml(input.html, input.finalUrl, { sellerId: seller.id, requestedUrl: seller.url, condition: seller.condition });
  }, { counts: job.manual === JOINED });
  return { verdict, keep_tab: false };
}

// ---------------------------------------------------------------------------
// Verify pings

/**
 * One ntfy ping per host per local day, daytime only, to the owners of the
 * sellers waiting on that host's human check (admins, by routing). A check
 * that comes up at night is pinged the next morning, if still waiting.
 */
export async function sendDueVerifyPings(now: number, s: BrowserBoxSettings = browserBoxSettings()): Promise<number> {
  if (!s.enabled || !inDaytimeWindow(now, s)) return 0;
  const today = localClock(now, s.timeZone).day;
  const waiting = getDb().prepare(
    `SELECT j.host, t.user_id FROM browser_jobs j
     JOIN tracker_urls tu ON tu.id = j.tracker_url_id
     JOIN trackers t ON t.id = tu.tracker_id
     WHERE j.state = 'waiting_human'
       AND ${OWNER_RUNS_SQL}
     GROUP BY j.host, t.user_id`,
  ).all() as { host: string; user_id: number | null }[];

  const byHost = new Map<string, number[]>();
  for (const w of waiting) {
    if (w.user_id === null) continue;
    byHost.set(w.host, [...(byHost.get(w.host) ?? []), w.user_id]);
  }
  let sent = 0;
  for (const [host, userIds] of byHost) {
    const row = hostRow(host);
    if (row.last_ping_day === today) continue;
    // Mark first: a failing ntfy is logged, not retried every minute.
    saveHostRow({ ...row, last_ping_day: today });
    for (const userId of userIds) {
      const ntfyUrl = getSetting('ntfy_url', userId);
      if (!ntfyUrl) {
        logger.warn({ host, userId }, 'Patient browser needs a human check but the owner has no ntfy channel');
        continue;
      }
      const ok = await withEgressPolicy(policyForUser(userId), () => sendNtfyDigest(
        `Verify ${host} for Price Tracker`,
        'A store check is waiting for you. Open the patient browser and complete it; checks resume by themselves.',
        ntfyUrl,
        getSetting('ntfy_token', userId) || undefined,
        s.viewUrl || undefined,
      ));
      if (ok) {
        sent++;
        logger.info({ host, userId }, 'Patient browser verify ping sent');
      } else {
        logger.error({ host, userId }, 'Patient browser verify ping failed');
      }
    }
  }
  return sent;
}

// ---------------------------------------------------------------------------
// Tick and status

/** Called from the scheduler's minute tick. */
export function browserBoxTick(now: number, rand: () => number = Math.random): void {
  const s = browserBoxSettings();
  syncBrowserBoxRouting(now, s);
  if (!s.enabled) return;
  expireBrowserJobs(now, s);
  planBrowserJobs(now, rand, s);
  sendDueVerifyPings(now, s).catch(err => {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Patient browser verify pings failed');
  });
}

export interface BrowserBoxStatus {
  enabled: boolean;
  last_seen_at: string | null;
  queued: number;
  due: number;
  claimed: number;
  claimed_today: number;
  daily_budget: number;
  waiting: { host: string; since: string }[];
  paused_hosts: { host: string; until: string; deny_step: number }[];
}

/**
 * An admin lifts a store's pause early (say, after warming the box's profile
 * by hand). The deny step stays, so a repeat denial still backs off longer.
 * Clears the "turned away" note on that store's box sellers, whatever day
 * count it gave (each seller keeps the one from its own denial). False when
 * the store isn't paused.
 */
export function resumeBrowserBoxHost(host: string, now: number): boolean {
  const row = hostRow(host);
  if (row.paused_until_ms <= now) return false;
  saveHostRow({ ...row, paused_until_ms: 0 });
  const prefix = deniedNotePrefix(host);
  const sellers = getDb().prepare(
    `SELECT id, url, last_error FROM tracker_urls WHERE fetch_via = 'browser_box'`,
  ).all() as { id: number; url: string; last_error: string | null }[];
  for (const seller of sellers) {
    if (hostOf(seller.url) === host && seller.last_error?.startsWith(prefix)) {
      setSellerNote(seller.id, null, seller.last_error);
    }
  }
  logger.info({ host, denyStep: row.deny_step }, 'Patient browser pause lifted by an admin');
  return true;
}

/** Stores the box is backing off from right now. */
export function pausedBrowserBoxHosts(now: number): BrowserBoxStatus['paused_hosts'] {
  const paused = getDb().prepare(
    'SELECT host, paused_until_ms, deny_step FROM browser_box_hosts WHERE paused_until_ms > ?',
  ).all(now) as { host: string; paused_until_ms: number; deny_step: number }[];
  return paused.map(p => ({ host: p.host, until: new Date(p.paused_until_ms).toISOString(), deny_step: p.deny_step }));
}

export function browserBoxStatus(now: number): BrowserBoxStatus {
  const s = browserBoxSettings();
  const db = getDb();
  const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  const lastSeen = getState('last_seen_ms');
  const waiting = db.prepare(
    `SELECT host, MIN(challenge_at_ms) AS since FROM browser_jobs WHERE state = 'waiting_human' GROUP BY host`,
  ).all() as { host: string; since: number }[];
  return {
    enabled: s.enabled,
    last_seen_at: lastSeen === null ? null : new Date(lastSeen).toISOString(),
    queued: count(`SELECT COUNT(*) AS n FROM browser_jobs WHERE state = 'queued'`),
    due: count(`SELECT COUNT(*) AS n FROM browser_jobs WHERE state = 'queued' AND not_before_ms <= ?`, now),
    claimed: count(`SELECT COUNT(*) AS n FROM browser_jobs WHERE state = 'claimed'`),
    claimed_today: count('SELECT COUNT(*) AS n FROM browser_box_loads WHERE at_ms >= ?', localMidnight(now, s)),
    daily_budget: s.dailyBudget,
    waiting: waiting.map(w => ({ host: w.host, since: new Date(w.since).toISOString() })),
    paused_hosts: pausedBrowserBoxHosts(now),
  };
}

/** Test hook. */
export function _resetBrowserBoxWarningsForTests(): void {
  warned.clear();
}
