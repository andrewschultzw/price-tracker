import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { hashPassword } from '../auth/passwords.js';
import { asyncRoute } from '../lib/http-errors.js';
import { logger } from '../logger.js';
import { audit } from '../audit/log.js';
import {
  findResetAccount, recordResetRequest, checkResetToken, completeReset, sha256, TOKEN_PATTERN,
} from '../db/password-resets.js';
import { notifyAdminsOfResetRequest } from '../auth/reset-notify.js';
import { textOf } from '../lib/text-length.js';

/**
 * The public side of an admin-approved password reset, mounted at
 * /api/auth/password-reset (per-IP limits in auth/rate-limits.ts).
 *
 * Typing someone's email gets the typist nothing: the reply is the same for
 * every address, and only an admin's approval sends a link, to the account's
 * own stored address. Nothing here logs an email, token or password.
 */
const router = Router();

/** Requests per email address in a rolling day, counted after the reply. */
export const PER_EMAIL_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const perEmail = new Map<string, number[]>();
const PRUNE_EVERY_MS = 60 * 1000;
let lastPrune = 0;

/**
 * Take one of this address's daily requests; false when it has used them all.
 * Old entries are pruned at most once a minute, not on every request, so a
 * large map can't make each request walk all of it.
 */
function takeEmailSlot(email: string, now: number): boolean {
  if (now - lastPrune >= PRUNE_EVERY_MS) {
    lastPrune = now;
    for (const [key, times] of perEmail) {
      if (times.every(t => now - t >= DAY_MS)) perEmail.delete(key);
    }
  }
  const key = sha256(email.toLowerCase());
  const recent = (perEmail.get(key) ?? []).filter(t => now - t < DAY_MS);
  if (recent.length >= PER_EMAIL_PER_DAY) return false;
  recent.push(now);
  perEmail.set(key, recent);
  return true;
}

// Work done after the reply, tracked so tests can wait for it.
const pending = new Set<Promise<void>>();

export async function _drainResetQueueForTests(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled([...pending]);
}

export function _resetPerEmailCountsForTests(): void {
  perEmail.clear();
  lastPrune = 0;
}

/** Everything that depends on whether the account exists. Never throws. */
function processRequest(email: string): void {
  try {
    if (!takeEmailSlot(email, Date.now())) {
      logger.warn('password reset: per-email limit reached');
      return;
    }
    const account = findResetAccount(email);
    if (!account) {
      logger.info('password reset: unknown or inactive account');
      return;
    }
    const { id, created } = recordResetRequest(account.id);
    logger.info({ requestId: id, userId: account.id, repeat: !created }, 'password reset: requested');
    if (created) void notifyAdminsOfResetRequest(id, account.id);
  } catch (err) {
    // The error may quote the SQL, never the address: it is a bound parameter.
    logger.error({ err }, 'password reset: could not record a request');
  }
}

const requestSchema = z.object({ email: z.string().trim().max(254).email() });

// POST /api/auth/password-reset/request {email}
// The same 202 for every address, sent before the lookup, so neither the
// reply nor its timing says whether the account exists.
router.post('/request', (req: Request, res: Response) => {
  const parsed = requestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter a valid email address' });
    return;
  }
  res.status(202).json({ ok: true });
  const email = parsed.data.email;
  const work = new Promise<void>(resolve => setImmediate(() => {
    processRequest(email);
    resolve();
  }));
  pending.add(work);
  void work.finally(() => pending.delete(work));
});

const tokenSchema = z.object({ token: z.string().regex(TOKEN_PATTERN) });

// POST /api/auth/password-reset/check {token}
// Read-only: lets the page say "expired" before the user types a password.
// POST, so link scanners (which GET) can't use it up or probe it.
router.post('/check', (req: Request, res: Response) => {
  const parsed = tokenSchema.safeParse(req.body);
  if (!parsed.success) {
    res.json({ valid: false });
    return;
  }
  const result = checkResetToken(parsed.data.token);
  res.json({ valid: result.ok });
});

const completeSchema = z.object({
  token: z.string().regex(TOKEN_PATTERN),
  new_password: textOf(8, 200),
});

const INVALID = { error: 'This link is invalid or has expired', code: 'invalid_or_expired' };

// POST /api/auth/password-reset/complete {token, new_password}
router.post('/complete', asyncRoute(async (req: Request, res: Response) => {
  const parsed = completeSchema.safeParse(req.body);
  if (!parsed.success) {
    const badPassword = parsed.error.issues.some(i => i.path[0] === 'new_password');
    const tokenOk = !parsed.error.issues.some(i => i.path[0] === 'token');
    res.status(400).json(badPassword && tokenOk
      ? { error: 'Choose a password of 8 to 200 characters' }
      : INVALID);
    return;
  }
  // The slow hash first, outside the transaction (better-sqlite3's are synchronous).
  const passwordHash = await hashPassword(parsed.data.new_password);
  const result = completeReset(parsed.data.token, passwordHash);
  if (!result.ok) {
    logger.info({ reason: result.reason, requestId: result.requestId }, 'password reset: link refused');
    res.status(400).json(INVALID);
    return;
  }
  logger.info(
    { requestId: result.requestId, userId: result.userId, revokedApiTokens: result.revokedApiTokens },
    'password reset: completed',
  );
  // Nobody is signed in: the account is the target. Never the link.
  audit(req, {
    event: 'password_reset.link_used', targetType: 'user', targetId: result.userId,
    detail: `request ${result.requestId}; ${result.revokedApiTokens} API key(s) revoked`,
  });
  res.json({ ok: true });
}));

export default router;
