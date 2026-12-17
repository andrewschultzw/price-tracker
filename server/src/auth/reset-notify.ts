/**
 * What an admin-approved password reset sends: a push to the admins when a
 * new request comes in, and the link email to the account's own address
 * when an admin approves.
 *
 * The push carries only the request number (no email, no name). The email
 * carries only the link and when it stops working.
 */
import { randomUUID } from 'crypto';
import { getDb } from '../db/connection.js';
import { getSetting } from '../db/queries.js';
import { sendNtfyDigest } from '../notifications/ntfy.js';
import { sendEmail, type EmailContent } from '../notifications/email.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { policyForUser, withEgressPolicy } from '../net/egress.js';

export const MAX_RESET_PUSHES_PER_HOUR = 6;
const WINDOW_MS = 60 * 60 * 1000;
const sentAt = new Map<number, number[]>();

/** Test hook: forget the rolling counts. */
export function _resetResetPushCountsForTests(): void {
  sentAt.clear();
}

function takeSlot(adminId: number, now: number): boolean {
  const recent = (sentAt.get(adminId) ?? []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_RESET_PUSHES_PER_HOUR) {
    sentAt.set(adminId, recent);
    return false;
  }
  recent.push(now);
  sentAt.set(adminId, recent);
  return true;
}

/**
 * Push each admin with ntfy set up, at most MAX_RESET_PUSHES_PER_HOUR each,
 * under that admin's egress policy. Never throws or rejects; call without
 * awaiting. The admin page's badge is the fallback. An admin is not pushed
 * about a request for their own account (they can't approve it anyway).
 */
export async function notifyAdminsOfResetRequest(requestId: number, userId: number): Promise<void> {
  try {
    const admins = getDb().prepare(
      `SELECT id FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY id`,
    ).all() as { id: number }[];
    const now = Date.now();
    const sends: Promise<void>[] = [];
    for (const { id: adminId } of admins) {
      if (adminId === userId) continue;
      // One admin's broken settings must not stop the others' pushes.
      try {
        const url = getSetting('ntfy_url', adminId);
        if (!url) continue;
        if (!takeSlot(adminId, now)) {
          logger.warn({ adminId, requestId }, 'password reset: admin push skipped, hourly cap reached');
          continue;
        }
        const token = getSetting('ntfy_token', adminId) || undefined;
        sends.push(withEgressPolicy(policyForUser(adminId), () => sendNtfyDigest(
          'Price-Tracker password reset',
          `Password reset request #${requestId} — review in Admin`,
          url,
          token,
          `${config.publicUrl}/admin?tab=resets&id=${requestId}`,
        )).then(ok => {
          if (ok) logger.info({ adminId, requestId }, 'password reset: admin push sent');
          else logger.warn({ adminId, requestId }, 'password reset: admin push was not delivered');
        }).catch(err => {
          logger.error({ err, adminId, requestId }, 'password reset: admin push failed');
        }));
      } catch (err) {
        logger.error({ err, adminId, requestId }, 'password reset: admin push failed');
      }
    }
    await Promise.allSettled(sends);
  } catch (err) {
    logger.error({ err, requestId }, 'password reset: admin push setup failed');
  }
}

/** The link email. `expiresAt` is stored UTC without the "Z". */
export function resetEmail(token: string, expiresAt: string): EmailContent {
  const link = `${config.publicUrl}/reset-password#t=${token}`;
  const until = `${expiresAt.slice(0, 16).replace('T', ' ')} UTC`;
  const text = [
    'A password reset for your Price Tracker account was approved.',
    '',
    `This link works once, until ${until}:`,
    link,
    '',
    "If you didn't ask for this, ignore this email; your password stays the same.",
  ].join('\n');
  // The token is base64url and the public URL is the app's own config; both
  // are escaped anyway.
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const html = `<!doctype html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 24px;">
  <p>A password reset for your Price Tracker account was approved.</p>
  <p>This link works once, until ${esc(until)}:</p>
  <p><a href="${esc(link)}" style="color: #2563eb;">Choose a new password</a></p>
  <p style="color: #6b7280; font-size: 13px;">If you didn't ask for this, ignore this email; your password stays the same.</p>
</body></html>`;
  return { subject: 'Reset your Price Tracker password', text, html };
}

/**
 * Send the link. Throws on failure, with an error that carries only
 * nodemailer's code and SMTP response code: its own errors hold the
 * recipient (in `rejected` and the server's reply text), which must not
 * reach the log.
 */
export async function sendResetEmail(recipient: string, token: string, expiresAt: string): Promise<void> {
  try {
    await sendEmail(recipient, resetEmail(token, expiresAt), `<${randomUUID()}@price-tracker>`);
  } catch (err) {
    const e = err as { code?: unknown; responseCode?: unknown };
    throw Object.assign(new Error('reset email not sent'), {
      code: typeof e?.code === 'string' ? e.code : undefined,
      responseCode: typeof e?.responseCode === 'number' ? e.responseCode : undefined,
    });
  }
}
