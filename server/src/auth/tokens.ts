import jwt from 'jsonwebtoken';
import { randomBytes, createHash } from 'crypto';
import type { Response } from 'express';
import { config } from '../config.js';

export interface TokenPayload {
  userId: number;
  email: string;
  role: string;
  /**
   * The user's token_version when the token was signed. A token without it
   * (signed before the column existed) counts as version 0.
   */
  tv?: number;
  /**
   * The session the token belongs to: refresh_tokens.session_id, which a
   * session keeps across rotations. The token is accepted only while that
   * session's refresh token exists, so logging out ends it at once. Tokens
   * signed before sessions had ids have none and are refused (the client
   * renews and gets one).
   */
  sid?: string;
}

/** A new session id: 128 random bits, hex. */
export function newSessionId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * The access-token claims for a user row, with its current token version,
 * in the session `sessionId`.
 */
export function accessPayloadFor(user: {
  id: number; email: string; role: string; token_version: number;
}, sessionId: string): TokenPayload {
  return { userId: user.id, email: user.email, role: user.role, tv: user.token_version, sid: sessionId };
}

/** The one algorithm access tokens are signed with, and the only one accepted. */
const ACCESS_TOKEN_ALGORITHM = 'HS256';

export function signAccessToken(payload: TokenPayload): string {
  return jwt.sign(payload, config.jwtSecret, {
    algorithm: ACCESS_TOKEN_ALGORITHM,
    expiresIn: config.jwtAccessExpirySeconds,
  });
}

export function verifyAccessToken(token: string): TokenPayload {
  return jwt.verify(token, config.jwtSecret, { algorithms: [ACCESS_TOKEN_ALGORITHM] }) as TokenPayload;
}

export function generateRefreshToken(): string {
  return randomBytes(64).toString('hex');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// Secure comes from config.cookieSecure (COOKIE_SECURE env override),
// not isProduction — production deployments on plain LAN HTTP need
// non-Secure cookies or the browser rejects them (issue #76).
function baseCookieOptions() {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict' as const,
    path: '/',
  };
}

/** The access cookie alone (a renewal inside the rotation grace window). */
export function setAccessCookie(res: Response, accessToken: string): void {
  res.cookie('access_token', accessToken, {
    ...baseCookieOptions(),
    maxAge: config.jwtAccessExpirySeconds * 1000,
  });
}

export function setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
  const cookieOptions = baseCookieOptions();

  setAccessCookie(res, accessToken);

  res.cookie('refresh_token', refreshToken, {
    ...cookieOptions,
    maxAge: config.jwtRefreshExpiryDays * 24 * 60 * 60 * 1000,
    path: '/api/auth',
  });
}

export function clearAuthCookies(res: Response): void {
  const cookieOptions = baseCookieOptions();

  res.clearCookie('access_token', cookieOptions);
  res.clearCookie('refresh_token', { ...cookieOptions, path: '/api/auth' });
}
