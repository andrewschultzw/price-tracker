/**
 * Push to the admins when feedback arrives (feedback design, PR 3).
 *
 * Fire and forget: nothing here may fail or slow the submit response, and
 * every error is logged. The push never carries feedback text, links or who
 * sent it, only the item's number: the stranger's words are read in the
 * inbox, as text.
 *
 * At most MAX_PUSHES_PER_HOUR per admin in any rolling hour, counted in
 * memory (a restart forgets them, which only errs towards one more push).
 * Pushes over the cap are skipped and counted in the log; the inbox badge
 * still shows them.
 */
import { getDb } from '../db/connection.js';
import { getSetting } from '../db/queries.js';
import { sendNtfyDigest } from '../notifications/ntfy.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { policyForUser, withEgressPolicy } from '../net/egress.js';

export const MAX_PUSHES_PER_HOUR = 6;
const WINDOW_MS = 60 * 60 * 1000;

const sentAt = new Map<number, number[]>();

/** Test hook: forget the rolling counts. */
export function _resetAdminPushCountsForTests(): void {
  sentAt.clear();
}

/** Take a slot in this admin's rolling hour; false when they have used all of them. */
function takeSlot(adminId: number, now: number): boolean {
  const recent = (sentAt.get(adminId) ?? []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_PUSHES_PER_HOUR) {
    sentAt.set(adminId, recent);
    return false;
  }
  recent.push(now);
  sentAt.set(adminId, recent);
  return true;
}

/**
 * The one place an admin push leaves the app, under that admin's egress
 * policy (net/egress.ts): the admin may use a LAN ntfy server.
 */
async function sendAdminPush(adminId: number, ntfyUrl: string, ntfyToken: string | undefined, feedbackId: number): Promise<boolean> {
  return withEgressPolicy(policyForUser(adminId), () => sendNtfyDigest(
    'Price-Tracker feedback',
    `New feedback #${feedbackId} — review in Admin`,
    ntfyUrl,
    ntfyToken,
    `${config.publicUrl}/admin?tab=feedback&id=${feedbackId}`,
  ));
}

/**
 * Never throws, never rejects. Call without awaiting. Admins are pushed in
 * parallel, so one slow ntfy server doesn't hold up the others. An admin is
 * not pushed about feedback they sent themselves.
 */
export async function notifyAdminsOfFeedback(feedbackId: number, submitterId?: number): Promise<void> {
  try {
    const admins = getDb().prepare(
      `SELECT id FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY id`,
    ).all() as { id: number }[];
    const now = Date.now();
    let skipped = 0;
    const sends: Promise<void>[] = [];
    for (const { id: adminId } of admins) {
      if (adminId === submitterId) continue;
      try {
        const url = getSetting('ntfy_url', adminId);
        if (!url) continue;
        if (!takeSlot(adminId, now)) {
          skipped++;
          continue;
        }
        const token = getSetting('ntfy_token', adminId) || undefined;
        sends.push((async () => {
          const ok = await sendAdminPush(adminId, url, token, feedbackId);
          // One line per outcome. sendNtfyDigest's own failure log has no ids, so this is the one that names the item.
          if (ok) logger.info({ adminId, feedbackId }, 'feedback: admin push sent');
          else logger.warn({ adminId, feedbackId }, 'feedback: admin push was not delivered');
        })().catch(err => {
          logger.error({ err, adminId, feedbackId }, 'feedback: admin push failed');
        }));
      } catch (err) {
        logger.error({ err, adminId, feedbackId }, 'feedback: admin push failed');
      }
    }
    if (skipped > 0) {
      logger.warn({ feedbackId, skipped, perHour: MAX_PUSHES_PER_HOUR }, 'feedback: admin pushes skipped, hourly cap reached');
    }
    await Promise.allSettled(sends);
  } catch (err) {
    logger.error({ err, feedbackId }, 'feedback: admin push setup failed');
  }
}
