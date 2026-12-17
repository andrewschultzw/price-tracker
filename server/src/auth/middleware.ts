import type { Request, Response, NextFunction } from 'express';
import { verifyAccessToken, type TokenPayload } from './tokens.js';
import { getAuthStateById } from '../db/user-queries.js';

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
 * Every place that accepts an access token goes through here
 * (authMiddleware, and /api/health's optional admin fields).
 */
export function authenticateAccessToken(token: string): TokenPayload | null {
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
  return { userId: row.id, email: row.email, role: row.role, tv };
}

/** The user an `Authorization: Bearer <access token>` header stands for, or null (/api/health). */
export function bearerUser(authorization: string | undefined): TokenPayload | null {
  if (!authorization?.startsWith('Bearer ')) return null;
  return authenticateAccessToken(authorization.slice('Bearer '.length));
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  // If an earlier middleware (e.g., apiKeyMiddleware) has already set
  // req.user, skip the cookie check — the request is already authenticated.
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

  const user = authenticateAccessToken(token);
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
  req.user = user;
  next();
}

export function adminMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}
