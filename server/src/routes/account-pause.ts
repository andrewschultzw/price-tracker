import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { logger } from '../logger.js';
import { audit } from '../audit/log.js';
import { TOKEN_PATTERN } from '../db/password-resets.js';
import { pauseLinkUser, pauseByLink } from '../db/inactivity.js';

/**
 * The inactivity reminder's "I don't need my account" link, mounted at
 * /api/auth/account-pause (per-IP limit in auth/rate-limits.ts). The email
 * links to the /pause-account page, which reads the token from the URL's
 * fragment and calls these. Both are POSTs, and only "confirm" changes
 * anything, so a mail scanner that follows the link pauses no one. Nothing
 * here logs the token.
 */
const router = Router();

const tokenSchema = z.object({ token: z.string().regex(TOKEN_PATTERN) });

// POST /api/auth/account-pause/check {token}: read-only, so the page can say
// "expired" before asking.
router.post('/check', (req: Request, res: Response) => {
  const parsed = tokenSchema.safeParse(req.body);
  res.json({ valid: parsed.success && pauseLinkUser(parsed.data.token) !== null });
});

const INVALID = { error: 'This link is invalid or has expired', code: 'invalid_or_expired' };

// POST /api/auth/account-pause/confirm {token}: the user pressed "Pause my account".
router.post('/confirm', (req: Request, res: Response) => {
  const parsed = tokenSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(INVALID);
    return;
  }
  const userId = pauseByLink(parsed.data.token);
  if (userId === null) {
    logger.info('account pause: link refused');
    res.status(400).json(INVALID);
    return;
  }
  logger.info({ userId }, 'account pause: paused by the user, sessions ended');
  // Nobody is signed in: the account is the target. Never the link.
  audit(req, { event: 'user.paused', targetType: 'user', targetId: userId, detail: 'link' });
  res.json({ ok: true });
});

export default router;
