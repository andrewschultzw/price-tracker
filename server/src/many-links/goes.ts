import { getDb } from '../db/connection.js';
import {
  createTracker, getTrackerById, getTrackerUrlsForTracker, ownerCheckHold,
} from '../db/queries.js';
import { currencyFor } from '../lib/currency.js';
import { canonicalSellerUrl, normalizeTrackerUrl } from '../lib/normalize-url.js';
import { newItemName, usableScrapedTitle } from '../lib/placeholder-name.js';
import { sleep } from '../lib/sleep.js';
import { logger } from '../logger.js';
import { policyForRole } from '../net/egress.js';
import { boxReadsUrl, hostOf } from '../scheduler/browser-box.js';
import { inScrapeSlot } from '../scheduler/cron.js';
import { recordPreviewOnNewSeller } from '../scheduler/first-read.js';
import { isBlockedRetailerHost } from '../scraper/blocked-retailers.js';
import { withTimeout } from '../scraper/browser.js';
import { extractPrice, type ScrapeOutcome } from '../scraper/extractor.js';
import { classifyFailure, plainFailureMessage } from '../scraper/failure-kind.js';
import { ShopifyThrottledError } from '../scraper/shopify-pool.js';
import { LINE_PATIENCE_MS, lineWaitMs, takeLineTurn } from '../scraper/store-gap.js';

/**
 * "Several links": a user pastes links, and the server adds an item for each,
 * one after the other. One such run is a go.
 *
 * - One go at a time per user. It goes on when its page is closed, and is
 *   kept for an hour after it ends, for when they come back.
 * - One link is read at a time over all goes, and users take turns link by
 *   link. While a link waits for its store's gap (scraper/store-gap.ts), the
 *   next user whose store is free goes. A read lets checks go first until its
 *   link has waited a minute, other people's links included (inScrapeSlot).
 * - In memory. After a restart the go is gone and the counts below start
 *   again; what was added stays, and the page offers the rest again.
 */
export const LINKS_PER_GO = 20;
export const LINK_MAX_LENGTH = 2_000;
export const GOES_PER_HOUR = 3;
export const LINKS_PER_DAY = 60;
/** Every start asked for counts here, also one that is refused or answered at once. */
export const STARTS_PER_HOUR = 30;
/** Stores the patient browser reads, a few pages a day: each new item there takes one of those places for good. */
export const SLOW_LINKS_PER_DAY = 5;
export const KEEP_ENDED_MS = 60 * 60 * 1000;
/** A page that fails is tried again only this long after its load began. */
export const RETRY_FOR_MS = 30 * 1000;
/**
 * The longest one link may hold the shared place once its load began. A try
 * ends by itself within about 80 seconds (scraper/browser.ts), so with
 * RETRY_FOR_MS a load is over by then, unless it also waited long for a
 * browser or a Shopify place.
 */
export const READ_LIMIT_MS = 120 * 1000;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export type LineState =
  | 'waiting' // for the links before it, or for other people's
  | 'turn' // next, but its store or the checks go first
  | 'reading'
  | 'added'
  | 'added_later' // its first price comes with a later check
  | 'there' // the user has this item already
  | 'twice' // the same link is further up
  | 'not_link'
  | 'too_long'
  | 'not_allowed'
  | 'blocked' // a store that never lets us read it
  | 'slow_limit'
  | 'unread'
  | 'not_done';

export interface Line {
  /** As pasted, cut at LINK_MAX_LENGTH. */
  link: string;
  state: LineState;
  /** Why it couldn't be read. */
  why?: string;
  tracker_id?: number;
  name?: string;
  price?: number | null;
  currency?: string;
}

/** Why a go is over: all links answered, stopped by its user, or their account may not add items any more. */
export type GoEnd = 'done' | 'stopped' | 'account';

export interface GoView {
  key: string;
  ended: GoEnd | null;
  lines: Line[];
}

interface Go {
  key: string;
  userId: number;
  /** As sent, to tell the same start sent again from another one. */
  sent: string;
  lines: Line[];
  stop: AbortController;
  ended: GoEnd | null;
  endedAt: number;
  /** What it counts for in the limits. */
  counts: Counted | null;
  /** Since when its next link waits for its store. */
  since: number | null;
  /** The pages its links led to, by page, with the item each became: a sold-out item doesn't store its own. */
  led: Map<string, number>;
}

/** One go in the limits: its links that needed a read or a new item. */
interface Counted { at: number; links: number; slow: number }

const goes = new Map<number, Go>();
const counted = new Map<number, Counted[]>();
const starts = new Map<number, number[]>();
/** Goes with links left, in the order their users get the next turn. */
let turns: Go[] = [];
let running = false;
let closing = false;
/** Ends the runner's wait for a store early: something changed. */
let nap = new AbortController();

export type StartResult =
  | { go: GoView }
  | { refused: 'other_links' | 'running' | 'starts' | 'goes' | 'links'; left?: number };

/** This user's go, if there is one: running, or ended less than an hour ago. */
export function currentGo(userId: number, now: number = Date.now()): GoView | null {
  const go = goes.get(userId);
  if (go && go.ended && now - go.endedAt > KEEP_ENDED_MS) goes.delete(userId);
  return goes.has(userId) ? viewOf(goes.get(userId)!) : null;
}

const viewOf = (go: Go): GoView => ({ key: go.key, ended: go.ended, lines: go.lines });

/**
 * Start a go, or give the one this very request started before. Nothing is
 * awaited, so of two starts at the same moment the second finds the first.
 */
export function startGo(userId: number, key: string, links: string[], now: number = Date.now()): StartResult {
  forgetOld(now);
  const recent = starts.get(userId) ?? [];
  if (recent.length >= STARTS_PER_HOUR) return { refused: 'starts' };
  starts.set(userId, [...recent, now]);

  const sent = JSON.stringify(links);
  const last = goes.get(userId);
  if (last?.key === key) return last.sent === sent ? { go: viewOf(last) } : { refused: 'other_links' };
  if (last && !last.ended) return { refused: 'running' };

  const role = roleOf(userId);
  const past = counted.get(userId) ?? [];
  let slowLeft = SLOW_LINKS_PER_DAY - past.reduce((n, c) => n + c.slow, 0);
  let slow = 0;
  const seen = new Set<string>();
  const lines = links.map((raw): Line => {
    const link = raw.slice(0, LINK_MAX_LENGTH);
    if (raw.length > LINK_MAX_LENGTH) return { link, state: 'too_long' };
    if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return { link, state: 'not_link' };
    const url = canonicalSellerUrl(raw);
    const page = pageKey(url);
    if (seen.has(page)) return { link, state: 'twice' };
    seen.add(page);
    const mine = itemWith(userId, [url]);
    if (mine) return { link, state: 'there', ...mine };
    if (boxReadsUrl(url, role)) {
      if (slowLeft <= 0) return { link, state: 'slow_limit' };
      slowLeft--;
      slow++;
    } else if (isBlockedRetailerHost(url)) {
      return { link, state: 'blocked' };
    }
    return { link, state: 'waiting' };
  });

  const work = lines.filter(l => l.state === 'waiting').length;
  let counts: Counted | null = null;
  if (work > 0) {
    if (past.filter(c => now - c.at < HOUR).length >= GOES_PER_HOUR) return { refused: 'goes' };
    const left = LINKS_PER_DAY - past.reduce((n, c) => n + c.links, 0);
    if (work > left) return { refused: 'links', left: Math.max(0, left) };
    counts = { at: now, links: work, slow };
    counted.set(userId, [...past, counts]);
  }

  const go: Go = { key, userId, sent, lines, stop: new AbortController(), ended: null, endedAt: 0, counts, since: null, led: new Map() };
  goes.set(userId, go);
  logger.info({ userId, links: lines.length, work }, 'many links: started');
  if (work === 0) end(go, 'done');
  else {
    turns.push(go);
    nap.abort();
    void run();
  }
  return { go: viewOf(go) };
}

/** Stop a go: a link being read is finished, the rest is left. Null when the user has no such go. */
export function stopGo(userId: number, key: string): GoView | null {
  const go = currentGo(userId) && goes.get(userId);
  if (!go || go.key !== key) return null;
  if (!go.ended) {
    go.stop.abort();
    // One being read ends the go itself, when it is done.
    if (!go.lines.some(l => l.state === 'reading')) end(go, 'stopped');
    nap.abort();
  }
  return viewOf(go);
}

/** The server is shutting down: nothing more is loaded or added. */
export function stopAllGoes(): void {
  closing = true;
  for (const go of goes.values()) go.stop.abort();
  nap.abort();
}

function forgetOld(now: number): void {
  for (const [userId, go] of goes) if (go.ended && now - go.endedAt > KEEP_ENDED_MS) goes.delete(userId);
  for (const [userId, at] of starts) keep(starts, userId, at.filter(t => now - t < HOUR));
  for (const [userId, all] of counted) keep(counted, userId, all.filter(c => now - c.at < DAY));
}

function keep<T>(map: Map<number, T[]>, userId: number, left: T[]): void {
  if (left.length > 0) map.set(userId, left); else map.delete(userId);
}

function end(go: Go, how: GoEnd): void {
  if (go.ended) return;
  for (const l of go.lines) {
    if (l.state !== 'waiting' && l.state !== 'turn') continue;
    l.state = 'not_done';
    // Nothing was read or added for it, so it doesn't use up the day's links.
    if (go.counts) go.counts.links--;
    if (go.counts && boxReadsUrl(canonicalSellerUrl(l.link), roleOf(go.userId))) go.counts.slow--;
  }
  go.ended = how;
  go.endedAt = Date.now();
  logger.info({
    userId: go.userId, how, added: go.lines.filter(l => l.tracker_id && l.state !== 'there').length, links: go.lines.length,
  }, 'many links: ended');
}

/** The next link of a go. */
const nextLine = (go: Go): Line | undefined => go.lines.find(l => l.state === 'waiting' || l.state === 'turn');

/** One link at a time: the first user in turn whose store is free. */
async function run(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (!closing) {
      turns = turns.filter(go => !go.ended);
      if (turns.length === 0) return;
      let next: Go | null = null;
      let wait = Infinity;
      for (const go of turns) {
        const ms = waitOf(go);
        if (ms <= 0) {
          next = go;
          break;
        }
        wait = Math.min(wait, ms);
      }
      if (next) await step(next);
      else {
        nap = new AbortController();
        await sleep(wait, nap.signal);
      }
    }
  } finally {
    running = false;
  }
}

/** How long until a go's next link should ask for its store's turn. */
function waitOf(go: Go): number {
  const line = nextLine(go);
  if (!line) return 0;
  line.state = 'turn';
  go.since ??= Date.now();
  return lineWaitMs(canonicalSellerUrl(line.link), go.since);
}

/** Deal with a go's next link, and give the turn to the next user. */
async function step(go: Go): Promise<void> {
  const line = nextLine(go);
  if (line) {
    try {
      await addLine(go, line);
    } catch (err) {
      logger.error({ userId: go.userId, host: hostOf(line.link), err }, 'many links: a link failed');
      line.state = 'unread';
      line.why = plainFailureMessage('internal');
    }
  }
  if (closing || go.ended) return;
  if (go.stop.signal.aborted) return end(go, 'stopped');
  if (line?.state === 'turn') return; // its store was loaded meanwhile: it keeps its place
  go.since = null;
  turns = turns.filter(g => g !== go);
  if (nextLine(go)) turns.push(go);
  else end(go, 'done');
}

/** Read one link and add its item, or say why not. */
async function addLine(go: Go, line: Line): Promise<void> {
  const { userId } = go;
  if (!mayAdd(userId)) return end(go, 'account');
  const url = canonicalSellerUrl(line.link);
  const already = itemWith(userId, [url]);
  if (already) return void Object.assign(line, { state: 'there', ...already });

  const role = roleOf(userId);
  if (boxReadsUrl(url, role)) {
    // Not loaded by the server: the patient browser gets to it in its own time, and names it.
    const item = createTracker({ user_id: userId, name: newItemName(hostOf(url)), url, condition: 'new' });
    Object.assign(line, { state: 'added_later', tracker_id: item.id, name: item.name });
    return;
  }

  let read: ScrapeOutcome | null;
  try {
    read = await readInTurn(go, line, url, role);
  } catch (err) {
    const kind = classifyFailure(err);
    logger.warn({ userId, host: hostOf(url), kind, err: err instanceof Error ? err.message : String(err) }, 'many links: could not read a link');
    if (kind === 'not_allowed') line.state = 'not_allowed';
    else {
      line.state = 'unread';
      line.why = err instanceof ShopifyThrottledError
        ? 'This store is limiting how often we can look. Try again later.'
        : plainFailureMessage(kind);
    }
    return;
  }
  if (!read) return; // not loaded: stopped, or its store has to wait again

  const name = usableScrapedTitle(read.title);
  if (!name) {
    line.state = 'unread';
    line.why = "We couldn't tell what the product is called.";
    return;
  }

  // The load took a while. From here to the new item nothing is awaited.
  if (closing) return;
  if (!mayAdd(userId)) {
    line.state = 'turn'; // nothing was added for it
    return end(go, 'account');
  }
  const landed = 'price' in read ? read.readOnUrl || read.finalUrl : read.finalUrl;
  const meanwhile = itemWith(userId, [url, landed]) ?? itemLedTo(go, landed);
  if (meanwhile) return void Object.assign(line, { state: 'there', ...meanwhile });

  const item = createTracker({ user_id: userId, name, url, condition: 'new' });
  Object.assign(line, { state: 'added', tracker_id: item.id, name });
  go.led.set(pageKey(landed), item.id);
  const store = getTrackerUrlsForTracker(item.id).find(s => s.position === 0);
  if (!store) return;
  const outcome = 'price' in read ? { ...read, currency: currencyFor(landed || url) } : read;
  await recordPreviewOnNewSeller(userId, item.id, store, outcome);
  const now = getTrackerById(item.id, userId);
  if (now?.last_price != null) Object.assign(line, { price: now.last_price, currency: currencyFor(landed || url) });
  else if ('outOfStock' in read) line.price = null;
  else line.state = 'added_later';
}

/** Load the page once the checks let it. Null when the go was stopped first, or the store was loaded meanwhile. */
async function readInTurn(go: Go, line: Line, url: string, role: string | undefined): Promise<ScrapeOutcome | null> {
  const { signal } = go.stop;
  const since = go.since ?? Date.now();
  const slot = inScrapeSlot(async () => {
    if (signal.aborted || !(await takeLineTurn(url, since, signal))) return null;
    line.state = 'reading';
    return withTimeout(extractPrice(url, null, {
      condition: 'new', policy: policyForRole(role), retryUntil: Date.now() + RETRY_FOR_MS,
    }), READ_LIMIT_MS, 'many links read');
  }, since + LINE_PATIENCE_MS);
  // Stopped while it still waits in the queue: don't wait for that.
  return Promise.race([slot, whenAborted(signal).then(() => (line.state === 'reading' ? slot : null))]);
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** The account exists, and isn't paused or turned off. */
function mayAdd(userId: number): boolean {
  return roleOf(userId) !== undefined && ownerCheckHold(userId) === null;
}

function roleOf(userId: number): string | undefined {
  return getDb().prepare('SELECT role FROM users WHERE id = ?').pluck().get(userId) as string | undefined;
}

/** What makes two links the same page. */
const pageKey = (url: string): string => normalizeTrackerUrl(url) ?? url;

/** This user's item that has one of these pages, as its link or where a store of it leads. */
function itemWith(userId: number, urls: string[]): { tracker_id: number; name: string } | null {
  const row = getDb().prepare(`
    SELECT t.id AS tracker_id, t.name FROM trackers t
    WHERE t.user_id = @userId AND (
      t.normalized_url IN (SELECT value FROM json_each(@pages)) OR t.url IN (SELECT value FROM json_each(@pages))
      OR EXISTS (SELECT 1 FROM tracker_urls s WHERE s.tracker_id = t.id
        AND (s.page_key IN (SELECT value FROM json_each(@pages)) OR s.url IN (SELECT value FROM json_each(@pages)))))
    ORDER BY t.id LIMIT 1
  `).get({ userId, pages: JSON.stringify([...new Set(urls.flatMap(u => [u, pageKey(u)]))]) });
  return (row as { tracker_id: number; name: string } | undefined) ?? null;
}

/** The item another link of this go became, if that led to the same page and is still there. */
function itemLedTo(go: Go, landed: string): { tracker_id: number; name: string } | null {
  const id = go.led.get(pageKey(landed));
  const item = id === undefined ? undefined : getTrackerById(id, go.userId);
  return item ? { tracker_id: item.id, name: item.name } : null;
}

/** Test hook: as after a restart. */
export function _resetGoesForTests(): void {
  for (const go of goes.values()) {
    go.stop.abort();
    go.ended ??= 'stopped';
  }
  goes.clear();
  counted.clear();
  starts.clear();
  turns = [];
  nap.abort();
  closing = false;
}
