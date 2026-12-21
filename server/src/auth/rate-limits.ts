import type { Express, Request } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../logger.js';
import { audit } from '../audit/log.js';

/** Renewals allowed per client IP per minute. */
export const REFRESH_LIMIT_PER_MINUTE = 60;

/**
 * Password changes allowed per 15 minutes, per client IP here and per user
 * in routes/auth.ts: against guessing the current password from a stolen
 * session.
 */
export const CHANGE_PASSWORD_LIMIT = 5;

/** Password reset requests per client IP per hour. */
export const RESET_REQUESTS_PER_HOUR = 5;
/** Reset link checks and uses per client IP per 15 minutes. */
export const RESET_LINK_ATTEMPTS = 10;

/**
 * The path as Express's router matches it: case-insensitive, an optional
 * trailing slash, and repeated slashes collapsed (Express sends
 * `/api/auth//refresh` to the refresh route). Mounting each limiter on its
 * own path missed those spellings.
 */
function routePath(req: Request): string {
  return req.path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1').toLowerCase();
}

let lastLimitLog = 0;
let limitedSinceLog = 0;

/**
 * Rate limits on the auth endpoints, keyed on req.ip (app.ts sets
 * `trust proxy` to 1, so that is the real client behind the one proxy hop).
 * Mount before the auth routes.
 *
 * - Login and register: 5 per 15 minutes, against password guessing.
 * - Change password: its own 5 per 15 minutes (CHANGE_PASSWORD_LIMIT).
 * - Password reset: asking, 5 an hour; checking or using a link, 10 per 15
 *   minutes (routes/password-reset.ts).
 * - Renewal: lenient. A signed-in tab renews once per 15-minute expiry (one
 *   renewal per tab, client/src/api.ts), and any full page load without a
 *   valid access cookie, visitors' included, tries one renewal. 60 a minute
 *   per IP leaves room for a busy shared address and only stops a loop, which
 *   could otherwise push other users out of the rotation grace window
 *   (auth/refresh-grace.ts).
 */
export function mountAuthRateLimits(app: Express): void {
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { error: 'Too many attempts, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res, _next, options) => {
      // A refused sign-in never reaches the login route, so it is audited
      // here: once per address per window (the first refusal), not once per
      // request, so a flood of guesses writes one row. The address is the
      // row's IP; the account isn't named (the body isn't read here).
      const info = (req as Request & { rateLimit?: { used: number; limit: number } }).rateLimit;
      if (routePath(req) === '/login' && info && info.used === info.limit + 1) {
        audit(req, { event: 'auth.login_failed', detail: `rate limited (${info.limit} attempts per 15 minutes)` });
      }
      res.status(options.statusCode).json(options.message);
    },
  });

  const refreshLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: REFRESH_LIMIT_PER_MINUTE,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      // At most one line a minute, with a count; no IP or token.
      limitedSinceLog++;
      const now = Date.now();
      if (now - lastLimitLog >= 60_000) {
        logger.warn({ limit: 'refresh/minute', limited: limitedSinceLog }, 'auth: renewal rate limited');
        lastLimitLog = now;
        limitedSinceLog = 0;
      }
      res.status(429).json({ error: 'Too many requests, please try again shortly' });
    },
  });

  // Its own counter, so changing a password doesn't use up login attempts.
  const changePasswordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: CHANGE_PASSWORD_LIMIT,
    message: { error: 'Too many attempts, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Asking for a password reset: per IP. The per-address limit is counted
  // after the reply (routes/password-reset.ts), so its headers can't tell
  // which addresses have accounts.
  const resetRequestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: RESET_REQUESTS_PER_HOUR,
    message: { error: 'Too many requests, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
  });
  // Checking and using a reset link: per IP, against guessing tokens.
  const resetLinkLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: RESET_LINK_ATTEMPTS,
    message: { error: 'Too many attempts, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.use('/api/auth', (req, res, next) => {
    const path = routePath(req);
    if (path === '/login' || path === '/register') return authLimiter(req, res, next);
    if (path === '/change-password') return changePasswordLimiter(req, res, next);
    if (path === '/password-reset/request') return resetRequestLimiter(req, res, next);
    if (path === '/password-reset/check' || path === '/password-reset/complete') return resetLinkLimiter(req, res, next);
    if (path === '/refresh') return refreshLimiter(req, res, next);
    next();
  });
}

export function _resetRateLimitLogForTests(): void {
  lastLimitLog = 0;
  limitedSinceLog = 0;
}
