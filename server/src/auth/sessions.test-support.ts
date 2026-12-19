// Tests only (excluded from the build like *.test.ts). An access token is
// accepted only while its session has a live refresh token, so a test that
// signs one directly starts a session for it first.
import { signAccessToken, generateRefreshToken, newSessionId, type TokenPayload } from './tokens.js';
import { storeRefreshToken } from '../db/user-queries.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Start a session for `userId` (a refresh token stored, 30 days); its id. */
export function startTestSession(userId: number): string {
  const sessionId = newSessionId();
  storeRefreshToken(userId, generateRefreshToken(), new Date(Date.now() + 30 * DAY_MS).toISOString(), sessionId);
  return sessionId;
}

/** An access token with these claims, in a new live session of its user. */
export function sessionToken(claims: Omit<TokenPayload, 'sid'>): string {
  return signAccessToken({ ...claims, sid: startTestSession(claims.userId) });
}

/** sessionToken for a user row, with its current token version. */
export function sessionTokenForUser(user: { id: number; email: string; role: string; token_version: number }): string {
  return sessionToken({ userId: user.id, email: user.email, role: user.role, tv: user.token_version });
}
