import type { Request, Response, NextFunction } from 'express';
import { verifyAccessToken, type TokenPayload } from './tokens.js';
import { getAuthStateById, sessionIsLive } from '../db/user-queries.js';
import { noteUserSeen, type SeenState } from './last-seen.js';

declare global {
  namespace Express {
    interface Request {
      user?: TokenPayload;
    }
  }
}

/**
 * The signed-in user an access token stands for, or null. Beyond the JWT's
 * signature and expiry, the user must still exist, be active, and have the
 * token version the token was signed with: setUserPassword bumps it, so
 * every session from before a password change ends at once instead of
 * lasting out its 15 minutes. Role and email come from the row, not the
 * claims, so a demoted admin loses admin routes on the next request.
 *
 * The token must also name its session (`sid`), and that session must still
 * have an unexpired refresh token of the same user: logging out, or anything
 * else that ends the session, ends its access tokens at once, including one
 * in a renewal reply that lands after the logout. A token with no `sid`
 * (signed before sessions had ids, or by an older build after a rollback)
 * is refused; the client renews and gets one.
 *
 * Every place that accepts an access token as sign-in goes through here
 * (authMiddleware, authAllowingPasswordChange, which /auth/me uses, and
 * /api/health's optional admin fields), so all refuse the same tokens.
 * (Logout only reads a verified token's `sid`, to know which session to
 * end; it signs no one in.) It also says
 * whether the user must change their password; each caller decides what
 * that allows.
 */
export function authenticateAccessToken(
  token: string,
): { user: TokenPayload; mustChangePassword: boolean; seen: SeenState } | null {
  let claims: TokenPayload;
  try {
    claims = verifyAccessToken(token);
  } catch {
    return null;
  }
  const row = getAuthStateById(claims.userId);
  if (!row || !row.is_active) return null;
  const tv = claims.tv ?? 0;
  if (tv !== row.token_version) return null;
  const sid = claims.sid;
  if (typeof sid !== 'string' || !sessionIsLive(sid, row.id)) return null;
  return {
    user: { userId: row.id, email: row.email, role: row.role, tv, sid },
    mustChangePassword: row.must_change_password === 1,
    seen: { id: row.id, last_seen_at: row.last_seen_at, paused_at: row.paused_at, paused_reason: row.paused_reason },
  };
}

/**
 * The user an `Authorization: Bearer <access token>` header stands for, or
 * null (/api/health). A user who must change their password counts as no
 * one here, like everywhere outside the password-change routes.
 */
export function bearerUser(authorization: string | undefined): TokenPayload | null {
  if (!authorization?.startsWith('Bearer ')) return null;
  const auth = authenticateAccessToken(authorization.slice('Bearer '.length));
  return auth && !auth.mustChangePassword ? auth.user : null;
}

/** The 403 every route but the password-change ones sends a flagged user. */
export const PASSWORD_CHANGE_REQUIRED = {
  error: 'You need to choose a new password first',
  code: 'password_change_required',
} as const;

function sessionMiddleware(allowPasswordChange: boolean) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // If an earlier middleware (e.g., apiKeyMiddleware) has already set
    // req.user, skip the cookie check — the request is already
    // authenticated (and apiKeyMiddleware applies the same flag check, and
    // records the visit, noteUserSeen).
    // req.user is set below only after every check has passed, so a refused
    // request never carries a half-checked user to anything after it.
    if (req.user) {
      next();
      return;
    }

    const token = req.cookies?.access_token;

    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const auth = authenticateAccessToken(token);
    if (!auth) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }
    if (auth.mustChangePassword && !allowPasswordChange) {
      res.status(403).json(PASSWORD_CHANGE_REQUIRED);
      return;
    }
    req.user = auth.user;
    noteUserSeen(req, auth.seen);
    next();
  };
}

/**
 * A signed-in user from the access cookie. A user who must change their
 * password (after an admin reset) is refused with 403
 * `password_change_required`: the admin knows that password.
 */
export const authMiddleware = sessionMiddleware(false);

/**
 * authMiddleware, but also lets in a user who must change their password.
 * Only for what that user needs to do it: /me, change-password.
 */
export const authAllowingPasswordChange = sessionMiddleware(true);

export function adminMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}
