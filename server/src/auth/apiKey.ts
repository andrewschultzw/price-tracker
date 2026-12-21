import type { Request, Response, NextFunction } from 'express';
import { timingSafeEqual, createHash } from 'crypto';
import { getUserById } from '../db/user-queries.js';
import { findActiveTokenByHash, touchTokenLastUsed } from '../db/queries.js';
import { logger } from '../logger.js';
import { loggablePath } from '../lib/log-path.js';
import { audit } from '../audit/log.js';
import { PASSWORD_CHANGE_REQUIRED } from './middleware.js';
import { noteUserSeen } from './last-seen.js';

/** At most one warn and one audit row per user in this window for a refused shared key. */
export const SHARED_REFUSAL_LOG_WINDOW_MS = 5 * 60 * 1000;

/**
 * Per user: when a refusal was last logged, how many since were not, and the
 * user's token_version then. Every password change (an admin reset included)
 * bumps it, and so does "end all sessions" (endAllSessions), which then also
 * starts a new window: one early entry, harmless. The shared key names one
 * user, so this holds one entry.
 */
const sharedRefusals = new Map<number, { loggedAt: number; suppressed: number; tokenVersion: number }>();

function logSharedRefusal(req: Request, userId: number, suppressed: number): void {
  logger.warn({ userId, suppressed }, 'Shared API key refused: its user must change their password');
  audit(req, {
    event: 'api_key.shared_refused', targetType: 'user', targetId: userId,
    detail: suppressed > 0
      ? `its user must change their password (${suppressed} more refused since the last entry)`
      : 'its user must change their password',
  });
}

/**
 * Count a refusal, logging one per window. A refusal under a new password
 * (another admin reset) is news: it's logged at once, after any left
 * unlogged under the old one.
 */
function noteSharedRefusal(req: Request, userId: number, tokenVersion: number, now: number): void {
  let seen = sharedRefusals.get(userId);
  if (seen && seen.tokenVersion !== tokenVersion) {
    endSharedRefusals(req, userId);
    seen = undefined;
  }
  if (seen && now - seen.loggedAt < SHARED_REFUSAL_LOG_WINDOW_MS) {
    seen.suppressed++;
    return;
  }
  sharedRefusals.set(userId, { loggedAt: now, suppressed: 0, tokenVersion });
  logSharedRefusal(req, userId, seen?.suppressed ?? 0);
}

/** The key works again (the password was changed): report any refusals left unlogged, and forget them. */
function endSharedRefusals(req: Request, userId: number): void {
  const seen = sharedRefusals.get(userId);
  if (!seen) return;
  sharedRefusals.delete(userId);
  if (seen.suppressed > 0) logSharedRefusal(req, userId, seen.suppressed);
}

export function _resetSharedRefusalsForTests(): void {
  sharedRefusals.clear();
}

export function apiKeyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const headerValue = req.header('x-api-key');

  if (!headerValue) {
    next();
    return;
  }

  // Branch 1 — global PRICE_TRACKER_API_KEY (OpenClaw-style shared key).
  // Read from process.env at runtime to allow test env mutations.
  const globalApiKey = process.env.PRICE_TRACKER_API_KEY || '';
  const globalApiKeyUserId = parseInt(process.env.PRICE_TRACKER_API_KEY_USER_ID || '0', 10);
  const isGlobalKeyConfigured = !!(globalApiKey && globalApiKeyUserId > 0);

  if (isGlobalKeyConfigured) {
    const expected = Buffer.from(globalApiKey);
    const got = Buffer.from(headerValue);
    if (got.length === expected.length && timingSafeEqual(got, expected)) {
      const user = getUserById(globalApiKeyUserId);
      if (!user) {
        logger.warn(
          { userId: globalApiKeyUserId },
          'API key matched but PRICE_TRACKER_API_KEY_USER_ID does not exist',
        );
        res.status(401).json({ error: 'Invalid API key' });
        return;
      }
      if (!user.is_active) {
        logger.warn({ userId: user.id }, 'API key matched but its user is deactivated');
        res.status(401).json({ error: 'Invalid API key' });
        return;
      }
      // An admin reset revokes the user's own keys, but it can't revoke this
      // one (it lives in the server's environment). A forced reset usually
      // means the account may be compromised, so the key is refused until
      // the password is changed, as a session or per-user key would be.
      if (user.must_change_password) {
        // A client that keeps retrying would otherwise write a warn and an
        // audit row on every request: one of each per user per window, with
        // how many were refused since the last.
        noteSharedRefusal(req, user.id, user.token_version, Date.now());
        res.status(403).json(PASSWORD_CHANGE_REQUIRED);
        return;
      }
      endSharedRefusals(req, user.id);
      req.user = { userId: user.id, email: user.email, role: user.role };
      noteUserSeen(req, user);
      logger.info(
        { source: 'api-key', path: loggablePath(req), method: req.method, userId: user.id },
        'API key auth succeeded',
      );
      next();
      return;
    }
  }

  // Branch 2 — per-user token. Hash the incoming header and look up.
  const hash = createHash('sha256').update(headerValue).digest('hex');
  const token = findActiveTokenByHash(hash);
  if (token) {
    const user = getUserById(token.user_id);
    if (!user) {
      logger.warn({ tokenId: token.id, userId: token.user_id }, 'User token matched but user missing');
      res.status(401).json({ error: 'Invalid API key' });
      return;
    }
    if (!user.is_active) {
      logger.warn({ tokenId: token.id, userId: user.id }, 'User token matched but its user is deactivated');
      res.status(401).json({ error: 'Invalid API key' });
      return;
    }
    // An admin reset revokes every key and sets the flag, so this only
    // catches a key that somehow outlived it. (The shared key above gets the
    // same check.)
    if (user.must_change_password) {
      logger.warn({ tokenId: token.id, userId: user.id }, 'User token refused: its user must change their password');
      res.status(403).json(PASSWORD_CHANGE_REQUIRED);
      return;
    }
    touchTokenLastUsed(token.id);
    req.user = { userId: user.id, email: user.email, role: user.role };
    noteUserSeen(req, user);
    logger.info(
      { source: 'user-token', path: loggablePath(req), method: req.method, userId: user.id, tokenId: token.id },
      'API key auth succeeded',
    );
    next();
    return;
  }

  // Nothing from the key itself: a mistyped key is mostly the real one, and
  // the shared PRICE_TRACKER_API_KEY has no public prefix at all. The mount
  // point only, not the path: a path can carry a token (/api/buy/<token>).
  logger.info(
    { shape: headerValue.startsWith('pt_') ? 'user-key' : 'other', path: req.baseUrl, method: req.method },
    'api_token_auth_failed',
  );
  res.status(401).json({ error: 'Invalid API key' });
}
