import { Router, NextFunction, Request, Response } from 'express';
import { getAllSettings, setSetting } from '../db/queries.js';
import { testDiscordWebhook } from '../notifications/discord.js';
import { testNtfyWebhook } from '../notifications/ntfy.js';
import { testGenericWebhook } from '../notifications/webhook.js';
import { testEmail } from '../notifications/email.js';
import { testLimits } from '../notifications/test-limits.js';
import { config, isEmailConfigured, isWebPushConfigured } from '../config.js';
import { logger } from '../logger.js';
import { asyncRoute } from '../lib/http-errors.js';
import {
  assertAllowedUrl,
  EgressBlockedError,
  NOT_ALLOWED,
  policyForRole,
  withEgressPolicy,
} from '../net/egress.js';

const router = Router();

const ALLOWED_SETTING_KEYS = new Set([
  'discord_webhook_url',
  'ntfy_url',
  'ntfy_token',
  'generic_webhook_url',
  'email_recipient',
  'share_display_name',
  'share_in_deal_feed',
  'discord_cooldown_hours',
  'ntfy_cooldown_hours',
  'webhook_cooldown_hours',
  'email_cooldown_hours',
  'discord_min_confidence',
  'ntfy_min_confidence',
  'webhook_min_confidence',
  'email_min_confidence',
  'web_push_min_confidence',
  // Weekly digest (phase 3)
  'digest_enabled',
  'digest_channel',
  'digest_day',
  'digest_hour',
  'digest_always',
  // The release whose "What's new" card the user has dismissed.
  'last_seen_release',
  // 'true' once the user has answered the "Want to hear when the price
  // drops?" card, either way: it is never shown again.
  'alert_card_answered',
]);

// A release version (vYY.MM.DD, plus .N for later releases that day) or "dev".
const RELEASE_VERSION_RE = /^v\d{2}\.\d{2}\.\d{2}(\.\d+)?$/;
const RELEASE_VERSION_MAX = 20;

// Basic email shape check. Not RFC 5322 strict — SMTP will reject
// genuinely invalid addresses. We just want to catch obvious typos
// client-side and stop empty-looking strings from hitting SMTP.
// A bare address only: the mail library also reads `any words<a@b.c>`, which
// would put the user's own words in the To line of a mail sent from us.
const EMAIL_RE = /^[^@\s<>()[\]"\\,:;]+@[^@\s<>()[\]"\\,:;]+\.[^@\s<>()[\]"\\,:;]+$/;
const EMAIL_MAX = 254;
const isBareEmail = (value: string): boolean => value.length <= EMAIL_MAX && EMAIL_RE.test(value);

router.get('/', (req: Request, res: Response) => {
  const settings = getAllSettings(req.user!.userId);
  res.json(settings);
});

// Which kinds of alert this server can send, for the card that offers them,
// and the address its mail comes from (every mail shows it), to look for in spam.
router.get('/alert-choices', (_req: Request, res: Response) => {
  const email = isEmailConfigured();
  res.json({
    email,
    push: isWebPushConfigured(),
    email_from: email ? config.smtpFrom.replace(/^.*<([^<>]+)>\s*$/, '$1') : null,
  });
});

// Settings that are URLs we send to.
const DESTINATION_URL_KEYS = ['discord_webhook_url', 'ntfy_url', 'generic_webhook_url'] as const;

/**
 * Refuse a destination this user may not send to (net/egress.ts): not
 * http(s), or for non-admins a private or local address. Sends the 400
 * and returns true when refused. Each send checks again after resolving.
 */
async function destinationRefused(req: Request, res: Response, url: string): Promise<boolean> {
  try {
    await assertAllowedUrl(url, policyForRole(req.user?.role));
    return false;
  } catch (err) {
    if (!(err instanceof EgressBlockedError)) throw err;
    logger.warn({ userId: req.user?.userId, host: err.host, reason: err.reason }, 'Refused a notification URL');
    res.status(400).json({ error: NOT_ALLOWED });
    return true;
  }
}

router.put('/', asyncRoute(async (req: Request, res: Response) => {
  const body = req.body as Record<string, string>;
  // Before anything is saved, so a refused URL leaves every setting as it was.
  for (const key of DESTINATION_URL_KEYS) {
    const value = body[key];
    if (typeof value === 'string' && value !== '' && await destinationRefused(req, res, value)) return;
  }
  for (const [key, value] of Object.entries(body)) {
    if (!ALLOWED_SETTING_KEYS.has(key)) continue;
    if (typeof value !== 'string') continue;
    // Reject an obviously-malformed recipient rather than encrypting
    // garbage. Empty string is allowed — it's how the user clears the
    // setting.
    if (key === 'email_recipient' && value !== '' && !isBareEmail(value)) {
      res.status(400).json({ error: 'Invalid email address' });
      return;
    }
    // Cooldown values must be a non-negative integer string. Empty
    // string clears the override and falls back to the global default.
    if (key.endsWith('_cooldown_hours') && value !== '') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
        res.status(400).json({ error: `Invalid cooldown for ${key} — must be a non-negative integer` });
        return;
      }
    }
    // Digest settings: bounded enums/ints; empty string clears (falls back
    // to defaults: enabled, Sunday 8am, first-configured channel).
    if (key === 'digest_enabled' || key === 'digest_always') {
      if (value !== '' && value !== 'true' && value !== 'false') {
        res.status(400).json({ error: `${key} must be 'true' or 'false'` });
        return;
      }
    }
    if (key === 'digest_channel' && value !== '' && !['ntfy', 'discord', 'email', 'webhook'].includes(value)) {
      res.status(400).json({ error: 'digest_channel must be ntfy, discord, email, or webhook' });
      return;
    }
    if ((key === 'digest_day' || key === 'digest_hour') && value !== '') {
      const n = Number(value);
      const max = key === 'digest_day' ? 6 : 23;
      if (!Number.isInteger(n) || n < 0 || n > max) {
        res.status(400).json({ error: `${key} must be an integer 0-${max}` });
        return;
      }
    }
    // Min confidence values must be 'LOW', 'MEDIUM', or 'HIGH'.
    // Empty string clears the override and falls back to 'LOW' (default).
    if (key.endsWith('_min_confidence') && value !== '') {
      if (!['LOW', 'MEDIUM', 'HIGH'].includes(value)) {
        res.status(400).json({ error: `Invalid confidence level for ${key} — must be 'LOW', 'MEDIUM', or 'HIGH'` });
        return;
      }
    }
    if (key === 'alert_card_answered' && value !== '' && value !== 'true') {
      res.status(400).json({ error: "alert_card_answered must be 'true'" });
      return;
    }
    if (key === 'last_seen_release'
      && (value.length > RELEASE_VERSION_MAX || (value !== 'dev' && !RELEASE_VERSION_RE.test(value)))) {
      res.status(400).json({ error: 'last_seen_release must be a release version' });
      return;
    }
    setSetting(key, value, req.user!.userId);
  }
  const settings = getAllSettings(req.user!.userId);
  res.json(settings);
}));

router.post('/test-webhook', asyncRoute(async (req: Request, res: Response) => {
  const { url } = req.body;
  if (!url || typeof url !== 'string') {
    res.status(400).json({ error: 'Webhook URL is required' });
    return;
  }
  const result = await withEgressPolicy(policyForRole(req.user?.role), () => testDiscordWebhook(url));
  res.json({ success: result.ok, error: result.error });
}));

router.post('/test-ntfy', asyncRoute(async (req: Request, res: Response) => {
  const { url, token } = req.body;
  if (!url || typeof url !== 'string') {
    res.status(400).json({ error: 'ntfy URL is required' });
    return;
  }
  const tokenArg = typeof token === 'string' && token.length > 0 ? token : undefined;
  const result = await withEgressPolicy(policyForRole(req.user?.role), () => testNtfyWebhook(url, tokenArg));
  res.json({ success: result.ok, error: result.error });
}));

router.post('/test-generic-webhook', asyncRoute(async (req: Request, res: Response) => {
  const { url } = req.body;
  if (!url || typeof url !== 'string') {
    res.status(400).json({ error: 'Webhook URL is required' });
    return;
  }
  const result = await withEgressPolicy(policyForRole(req.user?.role), () => testGenericWebhook(url));
  res.json({ success: result.ok, error: result.error });
}));

// The only route that sends a test email; it goes to an address the user
// typed, so it is limited (notifications/test-limits.ts).
router.post('/test-email', (req: Request, res: Response, next: NextFunction) => {
  const { recipient } = req.body;
  if (!recipient || typeof recipient !== 'string') {
    res.status(400).json({ error: 'Recipient email is required' });
    return;
  }
  if (!isBareEmail(recipient)) {
    res.status(400).json({ error: 'Invalid email address' });
    return;
  }
  next();
}, ...testLimits('email'), asyncRoute(async (req: Request, res: Response) => {
  const result = await testEmail(req.body.recipient);
  res.json({ success: result.ok, error: result.error });
}));

export default router;
