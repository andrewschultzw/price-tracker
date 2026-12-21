import { randomUUID } from 'crypto';
import { isEmailConfigured } from '../config.js';
import { sendEmail, type EmailContent } from '../notifications/email.js';
import { audit } from '../audit/log.js';
import { logger } from '../logger.js';
import { mintToken } from '../db/password-resets.js';
import {
  usersDueForReminder, usersDueForPause, claimReminder, undoReminder, pauseInactiveUser,
  trackersForReminder, type InactiveUser,
} from '../db/inactivity.js';
import { reminderEmail, pausedEmail } from './emails.js';

export interface InactivitySweepResult {
  reminded: number;
  paused: number;
  failed: number;
}

/**
 * Send one email to the account's own address. Throws an error carrying only
 * nodemailer's code and SMTP response code: its own errors hold the
 * recipient, which must not reach the log (as auth/reset-notify.ts).
 */
async function send(recipient: string, content: EmailContent): Promise<void> {
  try {
    await sendEmail(recipient, content, `<${randomUUID()}@price-tracker>`);
  } catch (err) {
    const e = err as { code?: unknown; responseCode?: unknown };
    throw Object.assign(new Error('inactivity email not sent'), {
      code: typeof e?.code === 'string' ? e.code : undefined,
      responseCode: typeof e?.responseCode === 'number' ? e.responseCode : undefined,
    });
  }
}

async function remind(user: InactiveUser, now: Date): Promise<'sent' | 'skipped' | 'failed'> {
  // Everything that can throw before the send happens before the claim, so a
  // claim is only ever followed by the send or by its undo: nobody is marked
  // reminded (and later paused) without an email having gone out.
  const token = mintToken();
  const { count, top } = trackersForReminder(user.id);
  const content = reminderEmail(user.display_name, count, top, token);
  if (!claimReminder(user.id, token, now)) return 'skipped';
  try {
    await send(user.email, content);
  } catch (err) {
    // Nothing went out (as far as SMTP said): give the claim back, so the
    // next night tries again.
    const undone = undoReminder(user.id, token, user.inactivity_reminded_at, now);
    logger.error({ userId: user.id, err, undone }, 'inactivity: reminder not sent; the next night retries');
    return 'failed';
  }
  logger.info({ userId: user.id, trackers: count }, 'inactivity: reminder sent');
  audit(null, { event: 'user.inactivity_reminded', targetType: 'user', targetId: user.id });
  return 'sent';
}

async function pause(user: InactiveUser, now: Date): Promise<'paused' | 'skipped'> {
  if (!pauseInactiveUser(user.id, now)) return 'skipped';
  logger.info({ userId: user.id }, 'inactivity: account paused');
  audit(null, { event: 'user.paused', targetType: 'user', targetId: user.id, detail: 'inactive' });
  // The pause stands whether or not this arrives: they had the reminder, and
  // signing in turns everything back on.
  try {
    await send(user.email, pausedEmail(user.display_name, trackersForReminder(user.id).count));
  } catch (err) {
    logger.error({ userId: user.id, err }, 'inactivity: account paused, but the "paused" email was not sent');
  }
  return 'paused';
}

/**
 * The nightly inactivity job (ai/backfill-cron.ts, 03:00). Pauses users due
 * for it, then reminds users due for that. Safe to rerun: every step
 * re-checks its rule in one guarded UPDATE, so nobody is emailed twice for
 * one stretch. Does nothing when email isn't set up, so nobody is paused
 * without having been told. One user's failure doesn't stop the others.
 * Logs ids only.
 */
export async function runInactivitySweep(now: Date = new Date()): Promise<InactivitySweepResult> {
  const result: InactivitySweepResult = { reminded: 0, paused: 0, failed: 0 };
  if (!isEmailConfigured()) {
    logger.warn('inactivity: email is not configured, so nobody is reminded or paused');
    return result;
  }
  for (const user of usersDueForPause(now)) {
    try {
      if (await pause(user, now) === 'paused') result.paused++;
    } catch (err) {
      result.failed++;
      logger.error({ userId: user.id, err }, 'inactivity: pausing failed');
    }
  }
  for (const user of usersDueForReminder(now)) {
    try {
      const outcome = await remind(user, now);
      if (outcome === 'sent') result.reminded++;
      if (outcome === 'failed') result.failed++;
    } catch (err) {
      result.failed++;
      logger.error({ userId: user.id, err }, 'inactivity: reminding failed');
    }
  }
  logger.info(result, 'inactivity: nightly sweep done');
  return result;
}
