import { randomUUID } from 'crypto';
import { getDb } from '../db/connection.js';
import { getSetting, ownerCheckHold, type TrackerUrlCondition } from '../db/queries.js';
import { config, isEmailConfigured } from '../config.js';
import { logger } from '../logger.js';
import type { Confidence } from '../ai/confidence.js';
import {
  buildPriceAlertEmail,
  buildCombinedPriceAlertEmail,
  mailErrorForLog,
  sendEmail,
  type CombinedAlertItem,
  type EmailContent,
} from './email.js';
import { currencyFor } from '../lib/currency.js';
import { isBareEmail } from '../lib/bare-email.js';

/**
 * Email price alerts go through this outbox instead of straight to SMTP,
 * so that a user whose sellers alert close together (one product on two
 * sites, checked a minute apart) gets one email instead of one per seller.
 *
 * - enqueueEmailAlert() stores the alert. The scheduler's caller records the
 *   notifications row as before, so cooldowns and history are unchanged.
 * - flushEmailOutbox() runs every scheduler tick. Once a user's oldest
 *   pending alert is EMAIL_BATCH_WINDOW_MS old, it claims all that user's
 *   pending alerts (one UPDATE, so nothing else can take them), sends one
 *   email, and marks them sent. One alert renders exactly as the old
 *   per-seller email; two or more render as a combined summary.
 * - A failed send releases the batch to retry with backoff, up to
 *   EMAIL_MAX_ATTEMPTS, then marks it failed and logs an error.
 * - Sent and failed rows are deleted after 30 days.
 * - recoverEmailOutbox() runs at startup and re-sends batches that were
 *   claimed but never marked sent (a crash mid-send). The re-send reuses
 *   the batch's Message-ID, so if the first attempt did get through, mail
 *   clients can treat the two as one message. Delivery is at-least-once.
 */

export const EMAIL_BATCH_WINDOW_MS = 3 * 60_000;
export const EMAIL_MAX_ATTEMPTS = 5;
/** Backoff after a row's nth failed attempt: 1, 2, 4, 8 minutes. */
const RETRY_BASE_MS = 60_000;

export interface EnqueueEmailAlertInput {
  userId: number;
  trackerId: number;
  trackerUrlId: number;
  /** Alert-time display name, "<product> @ <site>" (the single-email subject). */
  name: string;
  url: string;
  price: number;
  /** The seller's price before this alert. */
  oldPrice: number | null;
  thresholdPrice: number | null;
  aiCommentary: string | null;
  confidence: Confidence | null;
  condition: TrackerUrlCondition | null;
  low: { tier: string; context: string } | null;
  /** The store's currency (lib/currency.ts). Rows queued before it: their link's store's. */
  currency?: string;
  /** A held read (notifications/held-read.ts). Rows queued before it go out unmarked. */
  held?: boolean;
}

type Payload = Omit<EnqueueEmailAlertInput, 'userId' | 'trackerId' | 'trackerUrlId'>;

/** A queued alert's currency; a row queued before it was stored goes by its link's store. */
function payloadCurrency(p: Payload): string {
  return p.currency ?? currencyFor(p.url);
}

interface OutboxRow {
  id: number;
  user_id: number;
  tracker_id: number;
  tracker_url_id: number | null;
  payload: string;
  attempts: number;
  product_name: string;
}

/**
 * Queue one seller's email alert. Returns true when queued (the caller then
 * records it like a sent notification), false when email can't be used.
 */
export function enqueueEmailAlert(input: EnqueueEmailAlertInput, now: number = Date.now()): boolean {
  const ids = { userId: input.userId, trackerId: input.trackerId, trackerUrlId: input.trackerUrlId };
  if (!isEmailConfigured()) {
    logger.error(ids, 'Email channel is not configured (missing SMTP_* env vars); email alert not queued');
    return false;
  }
  // Same rule the per-seller email always had: a target, or a record-low/stock reason.
  if (!input.thresholdPrice && !input.low) return false;
  const { userId, trackerId, trackerUrlId, ...payload } = input;
  try {
    getDb().prepare(`
      INSERT INTO email_outbox (user_id, tracker_id, tracker_url_id, payload, created_at_ms)
      VALUES (?, ?, ?, ?, ?)
    `).run(userId, trackerId, trackerUrlId, JSON.stringify(payload satisfies Payload), now);
    logger.info({ ...ids, price: input.price }, 'Email price alert queued');
    return true;
  } catch (err) {
    logger.error({ ...ids, err }, 'Email price alert could not be queued');
    return false;
  }
}

let busy: Promise<void> | null = null;

/**
 * Send every user batch whose window has closed. Overlapping calls (a slow
 * SMTP server spanning two ticks) share the running flush.
 */
export function flushEmailOutbox(now: number = Date.now()): Promise<void> {
  if (busy) return busy;
  busy = flushDue(now).finally(() => { busy = null; });
  return busy;
}

/**
 * Startup: re-send batches claimed by a process that died before marking
 * them sent. Call before the scheduler starts flushing.
 */
export async function recoverEmailOutbox(): Promise<void> {
  if (busy) await busy.catch(() => undefined);
  const run = (async () => {
    const batches = getDb().prepare(`
      SELECT DISTINCT batch_id FROM email_outbox
      WHERE batch_id IS NOT NULL AND sent_at_ms IS NULL AND failed_at_ms IS NULL
    `).all() as { batch_id: string }[];
    if (batches.length > 0) {
      logger.warn({ batches: batches.length }, 'Re-sending email alert batches interrupted before they were marked sent');
    }
    for (const { batch_id } of batches) {
      try {
        await sendBatch(batch_id, Date.now());
      } catch (err) {
        logger.error({ batchId: batch_id, err }, 'Email alert batch errored during recovery');
      }
    }
  })();
  busy = run.finally(() => { busy = null; });
  return busy;
}

/**
 * Shutdown: wait (bounded) for a flush or recovery in progress, so the DB
 * isn't closed between an accepted SMTP send and marking it sent.
 */
export async function waitForEmailOutboxIdle(timeoutMs: number = 20_000): Promise<void> {
  if (!busy) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    busy.catch(() => undefined),
    new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}

/** Sent and failed rows are kept this long (for debugging), then deleted. */
const RETAIN_MS = 30 * 24 * 60 * 60 * 1000;

async function flushDue(now: number): Promise<void> {
  const db = getDb();
  db.prepare(`
    DELETE FROM email_outbox
    WHERE (sent_at_ms IS NOT NULL AND sent_at_ms < ?) OR (failed_at_ms IS NOT NULL AND failed_at_ms < ?)
  `).run(now - RETAIN_MS, now - RETAIN_MS);

  const users = db.prepare(`
    SELECT DISTINCT user_id FROM email_outbox
    WHERE batch_id IS NULL AND sent_at_ms IS NULL AND failed_at_ms IS NULL
      AND created_at_ms <= ? AND not_before_ms <= ?
  `).all(now - EMAIL_BATCH_WINDOW_MS, now) as { user_id: number }[];

  for (const { user_id: userId } of users) {
    // Claim all the user's pending alerts, including newer ones still
    // inside their own window (they ride along rather than wait), but not
    // ones still waiting out a retry backoff.
    const batchId = randomUUID();
    try {
      const claimed = db.prepare(`
        UPDATE email_outbox SET batch_id = ?, claimed_at_ms = ?
        WHERE user_id = ? AND batch_id IS NULL AND sent_at_ms IS NULL AND failed_at_ms IS NULL
          AND not_before_ms <= ?
      `).run(batchId, now, userId, now).changes;
      if (claimed === 0) continue;
      await sendBatch(batchId, now);
    } catch (err) {
      // One user's bad batch must not hold up the others.
      logger.error({ userId, batchId, err }, 'Email alert batch errored');
    }
  }
}

async function sendBatch(batchId: string, now: number): Promise<void> {
  const db = getDb();
  const rows = db.prepare(`
    SELECT o.id, o.user_id, o.tracker_id, o.tracker_url_id, o.payload, o.attempts, t.name AS product_name
    FROM email_outbox o JOIN trackers t ON t.id = o.tracker_id
    WHERE o.batch_id = ? AND o.sent_at_ms IS NULL AND o.failed_at_ms IS NULL
    ORDER BY o.created_at_ms, o.id
  `).all(batchId) as OutboxRow[];
  if (rows.length === 0) return;
  const userId = rows[0].user_id;
  const logCtx = { userId, batchId, alerts: rows.length, trackerIds: [...new Set(rows.map(r => r.tracker_id))] };

  const fail = (reason: string) => {
    db.prepare('UPDATE email_outbox SET failed_at_ms = ?, last_error = ? WHERE batch_id = ? AND sent_at_ms IS NULL')
      .run(now, reason, batchId);
  };

  let recipient: string | undefined;
  let content: EmailContent;
  try {
    // Queued before its owner was paused (or deactivated): alerts stop with
    // the pause, so these are dropped, not held for later. Ids only.
    const hold = ownerCheckHold(userId);
    if (hold) {
      fail(`owner ${hold}`);
      logger.info({ ...logCtx, hold }, 'Email alert batch dropped: its owner is paused or deactivated');
      return;
    }
    recipient = getSetting('email_recipient', userId);
    if (!recipient) {
      fail('no email recipient');
      logger.warn(logCtx, 'Email alert batch dropped: the user has no email recipient set');
      return;
    }
    // Queued before the address was refused; its owner is told apart from this.
    if (!isBareEmail(recipient)) {
      fail('email address refused');
      logger.warn(logCtx, 'Email alert batch dropped: the saved address is refused');
      return;
    }
    try {
      content = render(rows);
    } catch (err) {
      fail(`render failed: ${err instanceof Error ? err.message : String(err)}`);
      logger.error({ ...logCtx, err }, 'Email alert batch could not be rendered');
      return;
    }
    await sendEmail(recipient, content, `<${batchId}@${messageIdDomain()}>`);
  } catch (err) {
    // Nothing was delivered (SMTP refused, or an error before sending):
    // count an attempt on each row and release it to retry after its
    // backoff, or give up on rows that have used all their attempts.
    // Neither the row nor the log gets the address a mail error can carry.
    const detail = mailErrorForLog(err);
    const message = String(detail.message ?? [detail.code, detail.originalCode, detail.responseCode, detail.command].filter(Boolean).join(' '));
    const gaveUp = db.prepare(`
      SELECT COUNT(*) AS c FROM email_outbox
      WHERE batch_id = ? AND sent_at_ms IS NULL AND attempts + 1 >= ?
    `).get(batchId, EMAIL_MAX_ATTEMPTS) as { c: number };
    // SET expressions all see the row's old values (SQLite), so each CASE
    // tests the pre-increment attempts.
    db.prepare(`
      UPDATE email_outbox SET
        attempts = attempts + 1,
        last_error = ?,
        failed_at_ms = CASE WHEN attempts + 1 >= ? THEN ? ELSE NULL END,
        batch_id = CASE WHEN attempts + 1 >= ? THEN batch_id ELSE NULL END,
        claimed_at_ms = CASE WHEN attempts + 1 >= ? THEN claimed_at_ms ELSE NULL END,
        not_before_ms = ? + ? * (1 << attempts)
      WHERE batch_id = ? AND sent_at_ms IS NULL
    `).run(
      message,
      EMAIL_MAX_ATTEMPTS, now,
      EMAIL_MAX_ATTEMPTS,
      EMAIL_MAX_ATTEMPTS,
      now, RETRY_BASE_MS,
      batchId,
    );
    if (gaveUp.c > 0) {
      logger.error({ ...logCtx, gaveUp: gaveUp.c, err: detail }, 'Email alert batch failed; giving up on alerts out of attempts');
    } else {
      logger.warn({ ...logCtx, err: detail }, 'Email alert batch failed; will retry');
    }
    return;
  }

  try {
    db.prepare('UPDATE email_outbox SET sent_at_ms = ? WHERE batch_id = ? AND sent_at_ms IS NULL').run(now, batchId);
  } catch (err) {
    // Delivered but not marked: the rows stay claimed, and startup recovery
    // re-sends them with the same Message-ID. Don't release them here, or the
    // next tick would re-send under a new Message-ID.
    logger.error({ ...logCtx, err }, 'Email alert batch sent but could not be marked sent');
    return;
  }
  logger.info(logCtx, 'Email alert batch sent');
}

/**
 * One email for the batch. A seller that alerted twice in the window shows
 * once, at its latest alert. One remaining alert renders as the classic
 * per-seller email.
 */
function render(rows: OutboxRow[]): EmailContent {
  const latest = new Map<string, OutboxRow>();
  for (const r of rows) {
    const key = r.tracker_url_id !== null ? `s${r.tracker_url_id}` : `r${r.id}`;
    latest.delete(key);
    latest.set(key, r);
  }
  const kept = [...latest.values()].map(r => ({ row: r, p: JSON.parse(r.payload) as Payload }));

  if (kept.length === 1) {
    const { p } = kept[0];
    const single = buildPriceAlertEmail(
      { name: p.name, url: p.url, threshold_price: p.thresholdPrice },
      p.price, p.aiCommentary, p.confidence, p.condition, p.low, payloadCurrency(p), p.held === true,
    );
    if (!single) throw new Error('alert has neither a target nor a record-low reason');
    return single;
  }

  const items: CombinedAlertItem[] = kept.map(({ row, p }) => ({
    trackerId: row.tracker_id,
    productName: row.product_name,
    url: p.url,
    price: p.price,
    oldPrice: p.oldPrice,
    thresholdPrice: p.thresholdPrice,
    confidence: p.confidence,
    aiCommentary: p.aiCommentary,
    condition: p.condition,
    low: p.low,
    currency: payloadCurrency(p),
    held: p.held === true,
  }));
  return buildCombinedPriceAlertEmail(items);
}

/** The domain of the From address, for Message-IDs ("<batch@domain>"). */
function messageIdDomain(): string {
  const match = (config.smtpFrom ?? '').match(/@([A-Za-z0-9.-]+)>?\s*$/);
  return match ? match[1] : 'price-tracker.invalid';
}
