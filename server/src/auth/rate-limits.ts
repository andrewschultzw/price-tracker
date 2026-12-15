import type { Express } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../logger.js';

/** Renewals allowed per client IP per minute. */
export const REFRESH_LIMIT_PER_MINUTE = 60;

/**
 * Rate limits on the auth endpoints, keyed on req.ip (index.ts sets
 * `trust proxy` to 1, so that is the real client behind the one proxy hop).
 * Mount before the auth routes.
 *
 * - Login and register: 5 per 15 minutes, against password guessing.
 * - Renewal: lenient. A signed-in browser renews about once per tab every
 *   15 minutes (one renewal per tab per expiry, client/src/api.ts), so 60 a
 *   minute only stops a loop, which could otherwise push other users out
 *   of the rotation grace window (auth/refresh-grace.ts).
 */
export function mountAuthRateLimits(app: Express): void {
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { error: 'Too many attempts, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/api/auth/login', authLimiter);
  app.use('/api/auth/register', authLimiter);

  app.use('/api/auth/refresh', rateLimit({
    windowMs: 60 * 1000,
    limit: REFRESH_LIMIT_PER_MINUTE,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      // No IP or token in the log: a count of these lines is what matters.
      logger.warn({ limit: 'refresh/minute' }, 'auth: renewal rate limited');
      res.status(429).json({ error: 'Too many requests, please try again shortly' });
    },
  }));
}
