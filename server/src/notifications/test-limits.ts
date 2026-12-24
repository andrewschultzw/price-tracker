import type { Request, RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../logger.js';

/** Tests one user may send per hour, for each kind (email, push). */
export const TESTS_PER_USER_PER_HOUR = 5;
/** Tests the whole server sends per hour, for each kind: many accounts can't add up. */
export const TESTS_PER_SERVER_PER_HOUR = 30;

const HOUR_MS = 60 * 60 * 1000;

/**
 * The limits on sending a test message, as handlers to put after the request
 * has been checked and right before the send, so a mistyped address doesn't
 * use one up. Counted per user, never per address or device: changing those
 * doesn't give more. The user's own limit comes first, so someone over it
 * can't use up the server's. Each hour starts at the first test counted in
 * it, so the end of one and the start of the next can lie close together.
 * Kept in memory: a restart starts them again.
 */
export function testLimits(kind: 'email' | 'push'): RequestHandler[] {
  const perUser = rateLimit({
    windowMs: HOUR_MS,
    limit: TESTS_PER_USER_PER_HOUR,
    // Mounted behind authMiddleware, so there is always a user.
    keyGenerator: (req: Request) => `user:${req.user!.userId}`,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      logger.warn({ userId: req.user!.userId, kind, limit: 'user/hour' }, 'Test message rate limited');
      res.status(429).json({ error: "Too many tests in the last hour. Please try again later." });
    },
  });
  const perServer = rateLimit({
    windowMs: HOUR_MS,
    limit: TESTS_PER_SERVER_PER_HOUR,
    keyGenerator: () => 'server',
    standardHeaders: false,
    legacyHeaders: false,
    handler: (req, res) => {
      logger.warn({ userId: req.user!.userId, kind, limit: 'server/hour' }, 'Test message rate limited');
      res.status(429).json({ error: "Tests can't be sent right now. Please try again in an hour." });
    },
  });
  return [perUser, perServer];
}
