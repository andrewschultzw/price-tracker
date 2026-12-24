/**
 * The address a user's alert emails go to, and what happens to a saved
 * one that doesn't fit the rule for them (lib/bare-email.ts). It is not sent
 * to; its owner is told once, and Settings shows it until it is changed.
 * The address itself is never logged.
 */
import { randomUUID } from 'crypto';
import { getDb } from '../db/connection.js';
import { getSetting, setSetting } from '../db/queries.js';
import { config, isEmailConfigured } from '../config.js';
import { isBareEmail } from '../lib/bare-email.js';
import { logger } from '../logger.js';
import { mailErrorForLog, sendEmail, type EmailContent } from './email.js';

/** Where to send a user's alert emails: undefined when none is saved, or the saved one is refused. */
export function alertEmailFor(userId: number): string | undefined {
  const saved = getSetting('email_recipient', userId);
  return saved && isBareEmail(saved) ? saved : undefined;
}

/** Whether settings hold an alert address that isn't sent to. */
export function alertEmailRefused(settings: Record<string, string>): boolean {
  return !!settings.email_recipient && !isBareEmail(settings.email_recipient);
}

/** Per user: 'true' once the owner has been told; until then, when that was last tried (ISO time). */
const TOLD_KEY = 'email_refused_told';
/** A try that didn't end in 'true' (a failure, or a stop in the middle) is repeated after this: the next night's run. */
const TRY_AGAIN_MS = 12 * 60 * 60_000;

function refusedEmail(): EmailContent {
  const settingsUrl = `${config.publicUrl}/settings`;
  const lines = [
    "We can't send to the alert address saved in your Price Tracker settings, so your alert emails are off.",
    'To turn them back on, open Settings, enter just the email address (like name@example.com) under Email, and press Save.',
    'Any other alerts you have set up still work.',
  ];
  return {
    subject: 'Your Price Tracker alert emails are off',
    text: [...lines, `Settings: ${settingsUrl}`].join('\n\n'),
    // Our own words and the app's own configured URL.
    html: `<!doctype html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 24px;">
${lines.map(l => `  <p>${l}</p>`).join('\n')}
  <p><a href="${settingsUrl}" style="color: #2563eb;">Open Settings</a></p>
</body></html>`,
  };
}

/**
 * Tell each owner of a refused alert address, once, at their account's own
 * address. Runs at startup and every night, not when an alert is due, so
 * alerts never wait for it. One that couldn't be sent is tried again another
 * night; one user's failure doesn't stop the others. Paused and deactivated
 * users get no alerts: a paused one is told once they are back.
 */
export async function tellOwnersOfRefusedAddress(now: number = Date.now()): Promise<void> {
  if (!isEmailConfigured()) return;
  const db = getDb();
  const owners = db.prepare(`
    SELECT u.id, u.email FROM users u
    JOIN settings s ON s.user_id = u.id AND s.key = 'email_recipient' AND s.value != ''
    WHERE u.is_active = 1 AND u.paused_at IS NULL
    ORDER BY u.id
  `).all() as { id: number; email: string }[];

  for (const { id: userId, email } of owners) {
    try {
      if (alertEmailFor(userId)) continue;
      // The try is noted before the send, so two runs at once can't both tell
      // them. Nothing noted: told already, or tried a short while ago.
      const noted = db.prepare(`
        INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?)
        ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value WHERE value != 'true' AND value <= ?
      `).run(userId, TOLD_KEY, new Date(now).toISOString(), new Date(now - TRY_AGAIN_MS).toISOString()).changes;
      if (noted === 0) continue;
      try {
        await sendEmail(email, refusedEmail(), `<${randomUUID()}@price-tracker>`);
      } catch (err) {
        logger.error({ userId, err: mailErrorForLog(err) }, 'Alert address refused, but its owner could not be told; will try again');
        continue;
      }
      setSetting(TOLD_KEY, 'true', userId);
      logger.info({ userId }, 'Alert address refused: its owner was told');
    } catch (err) {
      logger.error({ userId, err }, 'Checking a saved alert address failed');
    }
  }
}
