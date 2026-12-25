import { Router, Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import {
  signAccessToken, verifyAccessToken, accessPayloadFor, generateRefreshToken, hashToken, newSessionId,
  setAuthCookies, setAccessCookie, clearAuthCookies,
} from '../auth/tokens.js';
import { graceSessionFor, recordRotation, rotationSuccessors } from '../auth/refresh-grace.js';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { authAllowingPasswordChange } from '../auth/middleware.js';
import { CHANGE_PASSWORD_LIMIT } from '../auth/rate-limits.js';
import { cookieOnly } from './admin-feedback.js';
import { asyncRoute } from '../lib/http-errors.js';
import { isBareEmail } from '../lib/bare-email.js';
import { utcTimePassed } from '../lib/utc-time.js';
import {
  getUserByEmail, getUserById, createUser, getUserCount,
  getInviteByCode, InviteTakenError,
  storeRefreshToken, getRefreshTokenByHash, rotateRefreshToken,
  deleteRefreshToken, deleteAllRefreshTokensForUser, deleteSession, sessionIsLive, sessionReplacingToken,
  assignOrphanedTrackersToUser, assignOrphanedSettingsToUser,
  setUserPassword, endAllSessions,
} from '../db/user-queries.js';
import { getSetting } from '../db/queries.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { audit } from '../audit/log.js';
import { textOf } from '../lib/text-length.js';

const router = Router();

const registerSchema = z.object({
  email: z.string().email().refine(isBareEmail, 'Invalid email'),
  password: textOf(8),
  display_name: textOf(1, 100),
  invite_code: z.string().optional(),
  setup_token: z.string().optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});

let setupToken: string | null = null;

export function getSetupToken(): string | null {
  return setupToken;
}

export function generateSetupToken(): string {
  setupToken = randomBytes(32).toString('hex');
  return setupToken;
}

function refreshExpiry(): string {
  return new Date(Date.now() + config.jwtRefreshExpiryDays * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Sign this browser in to a new session (login, register, a password
 * change): a new session id, its first refresh token, and both cookies.
 */
function startSession(res: Response, user: { id: number; email: string; role: string; token_version: number }): void {
  const sessionId = newSessionId();
  const refreshToken = generateRefreshToken();
  storeRefreshToken(user.id, refreshToken, refreshExpiry(), sessionId);
  setAuthCookies(res, signAccessToken(accessPayloadFor(user, sessionId)), refreshToken);
}

// GET /api/auth/invite-info/:code
// Public endpoint (no auth required) — validates invite code and returns inviter info
router.get('/invite-info/:code', (req: Request, res: Response) => {
  const code = typeof req.params.code === 'string' ? req.params.code : '';
  const invite = getInviteByCode(code);

  if (!invite) {
    res.status(404).json({ valid: false, reason: 'not_found' });
    return;
  }

  if (invite.used_by !== null) {
    res.status(409).json({ valid: false, reason: 'already_used' });
    return;
  }

  if (invite.expires_at && utcTimePassed(invite.expires_at)) {
    res.status(410).json({ valid: false, reason: 'expired' });
    return;
  }

  // Look up inviter and check share_display_name setting
  let inviter_name: string | null = null;
  if (invite.created_by) {
    const inviter = getUserById(invite.created_by);
    if (inviter) {
      const shareSetting = getSetting('share_display_name', inviter.id);
      inviter_name = shareSetting === 'true' ? inviter.display_name : null;
    }
  }

  res.json({
    valid: true,
    inviter_name,
    expires_at: invite.expires_at,
  });
});

// POST /api/auth/register
router.post('/register', asyncRoute(async (req: Request, res: Response) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const { email, password, display_name, invite_code, setup_token: reqSetupToken } = parsed.data;

  const userCount = getUserCount();
  const isFirstUser = userCount === 0;
  // The invite checked below, by id: the audit row names it, never its code.
  let inviteId: number | null = null;

  if (isFirstUser) {
    if (!reqSetupToken || reqSetupToken !== setupToken) {
      res.status(403).json({ error: 'Invalid setup token' });
      return;
    }
  } else {
    if (!invite_code) {
      res.status(400).json({ error: 'Invite code is required' });
      return;
    }

    const invite = getInviteByCode(invite_code);
    if (!invite) {
      res.status(400).json({ error: 'Invalid invite code' });
      return;
    }
    if (invite.used_by) {
      res.status(400).json({ error: 'Invite code has already been used' });
      return;
    }
    if (invite.expires_at && utcTimePassed(invite.expires_at)) {
      res.status(400).json({ error: 'Invite code has expired' });
      return;
    }
    inviteId = invite.id;
  }

  if (getUserByEmail(email)) {
    res.status(409).json({ error: 'Email already registered' });
    return;
  }

  const passwordHash = await hashPassword(password);
  let user;
  try {
    // The invite is claimed with the user, in one transaction: another
    // sign-up on the same code while this one hashed gets it first or not at all.
    user = createUser({
      email,
      password_hash: passwordHash,
      display_name,
      role: isFirstUser ? 'admin' : 'user',
      ...(isFirstUser ? {} : { invite_code }),
    });
  } catch (err) {
    if (err instanceof InviteTakenError) {
      // Used by another sign-up meanwhile, or revoked: the same answers as the check above.
      const revoked = invite_code === undefined || !getInviteByCode(invite_code);
      logger.info({ inviteId, revoked }, 'Sign-up refused: its invite was used or revoked meanwhile');
      res.status(400).json({ error: revoked ? 'Invalid invite code' : 'Invite code has already been used' });
      return;
    }
    throw err;
  }

  audit(req, {
    event: 'user.registered', actorUserId: user.id, targetType: 'user', targetId: user.id,
    detail: isFirstUser ? 'first user (setup), admin' : 'with an invite',
  });
  if (!isFirstUser) {
    audit(req, { event: 'invite.used', actorUserId: user.id, targetType: 'invite', targetId: inviteId });
  }

  if (isFirstUser) {
    const trackers = assignOrphanedTrackersToUser(user.id);
    const settings = assignOrphanedSettingsToUser(user.id);
    logger.info({ userId: user.id, trackers, settings }, 'Assigned orphaned data to admin user');
    setupToken = null;
  }

  startSession(res, user);
  res.status(201).json({
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
  });
}));

// POST /api/auth/login
router.post('/login', asyncRoute(async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid credentials' });
    return;
  }

  const { email, password } = parsed.data;
  const user = getUserByEmail(email);

  if (!user || !await verifyPassword(password, user.password_hash)) {
    // The account when there is one; never the address typed (it may be
    // anything, a password included) or the password.
    audit(req, {
      event: 'auth.login_failed', targetType: user ? 'user' : null, targetId: user?.id ?? null,
      detail: user ? 'wrong password' : 'no such account',
    });
    res.status(401).json({ error: 'Invalid credentials' });
    return;
  }

  // Re-read after the (slow) bcrypt check: a password reset or deactivation
  // that landed meanwhile wins, or the old password would mint a session
  // that outlives the reset (its refresh token is stored after the reset
  // deleted the others).
  const current = getUserById(user.id);
  if (!current || !current.is_active
      || current.password_hash !== user.password_hash
      || current.token_version !== user.token_version) {
    audit(req, {
      event: 'auth.login_failed', targetType: 'user', targetId: user.id,
      detail: 'account changed during sign-in (deactivated or password reset)',
    });
    res.status(401).json({ error: 'Invalid credentials' });
    return;
  }

  startSession(res, current);
  audit(req, { event: 'auth.login', actorUserId: current.id, targetType: 'user', targetId: current.id });
  res.json({
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
    // After an admin reset: the client goes straight to the change-password page.
    must_change_password: current.must_change_password === 1,
  });
}));

// POST /api/auth/logout
// No authMiddleware: the refresh cookie alone identifies the session to end,
// so logging out still works after the 15-minute access token has expired.
// Cookies are cleared only when the request carried one: both are
// SameSite=Strict, so a forged cross-site POST carries neither and cannot
// sign the user out. (Sibling subdomains count as the same site.)
//
// Logout ends the whole session: every refresh token with its session id,
// so every access token of the session is refused at once, in every tab
// (authenticateAccessToken), including one in a renewal reply that reaches
// the browser after the logout. The session is found from, in turn:
// - the refresh cookie's stored row;
// - the row that replaced the refresh cookie's token (rotated_from), when a
//   renewal rotated it and the reply never reached the browser. Stored, so
//   it holds after a restart and past 30 seconds. One hop only. So the
//   holder of a token one rotation old can end that session (only end it:
//   never renew), until the session renews again;
// - the in-memory rotation record, when a renewal rotated that token in the
//   last 30 seconds (rotationSuccessors), which follows a chain of several
//   quick rotations; its replacements are ended too;
// - the access cookie's `sid`, once its signature and expiry verify, and
//   only a session of the user it was signed for (deleteSession matches
//   both). A further safeguard: a renewal usually follows an expired access
//   token, so a logout racing one rarely carries a live access cookie.
// Known gap (tasks/todo.md): a refresh cookie two or more rotations old,
// with no rotation record (a restart, or more than 30 seconds), names no
// session.
router.post('/logout', (req: Request, res: Response) => {
  const sessions: { userId: number; sessionId: string }[] = [];
  const refreshToken = req.cookies?.refresh_token;
  if (typeof refreshToken === 'string' && refreshToken) {
    const tokenHash = hashToken(refreshToken);
    const stored = getRefreshTokenByHash(tokenHash);
    if (stored) {
      deleteRefreshToken(stored.id);
      if (stored.session_id) sessions.push({ userId: stored.user_id, sessionId: stored.session_id });
    } else {
      const replaced = sessionReplacingToken(tokenHash);
      if (replaced) {
        logger.info({ userId: replaced.userId }, 'auth: logout named the session by a replaced refresh token');
        sessions.push(replaced);
      }
    }
    const rotation = rotationSuccessors(tokenHash);
    if (rotation) {
      sessions.push({ userId: rotation.userId, sessionId: rotation.sessionId });
      let replacements = 0;
      for (const hash of rotation.hashes) {
        const next = getRefreshTokenByHash(hash);
        if (next) {
          deleteRefreshToken(next.id);
          replacements++;
        }
      }
      if (replacements > 0) {
        logger.info({ userId: rotation.userId, replacements }, 'auth: logout also ended a just-rotated refresh token');
      }
    }
  }
  const accessToken = req.cookies?.access_token;
  if (typeof accessToken === 'string' && accessToken) {
    try {
      const claims = verifyAccessToken(accessToken);
      if (typeof claims.sid === 'string' && Number.isInteger(claims.userId)) {
        sessions.push({ userId: claims.userId, sessionId: claims.sid });
      }
    } catch {
      // Expired or not ours: it names no session to end. The refresh
      // cookie, if any, was handled above.
    }
  }
  for (const s of sessions) {
    const ended = deleteSession(s.sessionId, s.userId);
    if (ended > 0) logger.info({ userId: s.userId, ended }, 'auth: logout ended the rest of the session');
  }
  // Once per user whose session this named (none: nobody was signed in).
  for (const userId of new Set(sessions.map(s => s.userId))) {
    audit(req, { event: 'auth.logout', actorUserId: userId, targetType: 'user', targetId: userId });
  }
  if (refreshToken || accessToken) clearAuthCookies(res);
  res.json({ success: true });
});

// POST /api/auth/refresh
router.post('/refresh', (req: Request, res: Response) => {
  const refreshToken = req.cookies?.refresh_token;
  // A string only: cookie-parser turns a "j:{...}" cookie into an object,
  // which hashing would throw on (a 500 the client doesn't treat as signed out).
  if (typeof refreshToken !== 'string' || !refreshToken) {
    // The code tells the client that nobody was signed in here, not that a sign-in ended.
    res.status(401).json({ error: 'No refresh token', code: 'no_refresh_token' });
    return;
  }

  const tokenHash = hashToken(refreshToken);
  const stored = getRefreshTokenByHash(tokenHash);

  if (!stored) {
    // A token rotated moments ago by a parallel renewal (another request in
    // this tab, or another tab): a new access token in the same session, and
    // nothing else, since the browser already holds the new refresh token.
    const grace = graceSessionFor(tokenHash, hash => getRefreshTokenByHash(hash) !== undefined);
    if (grace !== null) {
      const graceUser = getUserById(grace.userId);
      if (graceUser && graceUser.is_active) {
        setAccessCookie(res, signAccessToken(accessPayloadFor(graceUser, grace.sessionId)));
        logger.info({ userId: graceUser.id }, 'auth: renewed inside the rotation grace window');
        res.json({ success: true });
        return;
      }
    }
    // No cookie wipe: a late, losing renewal must not delete the fresh
    // cookies another renewal has just set. An unknown token simply fails.
    res.status(401).json({ error: 'Invalid refresh token' });
    return;
  }

  if (utcTimePassed(stored.expires_at)) {
    deleteRefreshToken(stored.id);
    clearAuthCookies(res);
    res.status(401).json({ error: 'Refresh token expired' });
    return;
  }

  const user = getUserById(stored.user_id);
  if (!user || !user.is_active) {
    deleteAllRefreshTokensForUser(stored.user_id);
    clearAuthCookies(res);
    res.status(401).json({ error: 'Account deactivated' });
    return;
  }

  // The session keeps its id for life. Every start gives each row an id
  // (fillSessionIds); a row somehow without one starts its own session.
  const sessionId = stored.session_id ?? newSessionId();
  const newAccessToken = signAccessToken(accessPayloadFor(user, sessionId));
  const newRefreshToken = generateRefreshToken();
  rotateRefreshToken({ id: stored.id, tokenHash }, user.id, newRefreshToken, refreshExpiry(), sessionId);
  recordRotation(tokenHash, user.id, sessionId, hashToken(newRefreshToken));

  setAuthCookies(res, newAccessToken, newRefreshToken);
  res.json({ success: true });
});

const changePasswordSchema = z.object({
  current_password: textOf(1, 200),
  new_password: textOf(8, 200),
  revoke_api_tokens: z.boolean().optional(),
});

// Per user, on top of the per-IP limit in auth/rate-limits.ts: a stolen
// session can't guess the current password from many addresses. Going over
// it also ends every session of the user: a session lasts as long as it
// keeps renewing, so a limit alone would allow guessing forever and would let
// a thief keep the real user from changing the password. Ending only the
// session that asked isn't enough, since the request decides which refresh
// cookie it sends. The real user knows the password and signs in again; a
// thief who doesn't is out for good.
const changePasswordUserStore = new MemoryStore();
const changePasswordUserLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: CHANGE_PASSWORD_LIMIT,
  // Runs after authAllowingPasswordChange, so there is always a user.
  keyGenerator: req => `user:${req.user!.userId}`,
  store: changePasswordUserStore,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    const userId = req.user!.userId;
    endAllSessions(userId);
    // A fresh count after signing in again: only someone who knows the
    // password can, so this gives a thief nothing.
    Promise.resolve(changePasswordUserStore.resetKey(`user:${userId}`)).catch(err => {
      logger.error({ err, userId }, 'auth: could not reset the password change limit');
    });
    clearAuthCookies(res);
    logger.warn({ userId }, 'auth: password change rate limited; every session ended');
    res.status(429).json({ error: "Too many attempts, so you've been signed out everywhere. Sign in again to try once more." });
  },
});

export function _resetChangePasswordLimitForTests(): Promise<void> {
  return changePasswordUserStore.resetAll();
}

// POST /api/auth/change-password
// Session cookie only: an API key (the extension's) must not be able to
// change the password. Also open to a user who must change it after an
// admin reset; that clears the flag.
router.post(
  '/change-password',
  cookieOnly,
  authAllowingPasswordChange,
  changePasswordUserLimiter,
  asyncRoute(async (req: Request, res: Response) => {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter your current password and a new one of 8 to 200 characters' });
      return;
    }
    const { current_password, new_password, revoke_api_tokens } = parsed.data;
    const userId = req.user!.userId;

    const user = getUserById(userId);
    if (!user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!await verifyPassword(current_password, user.password_hash)) {
      // Worth noticing: a stolen session guessing looks like a run of these.
      logger.warn({ userId }, 'auth: password change refused, wrong current password');
      // The caller is signed in, so saying which field is wrong reveals nothing.
      res.status(400).json({ error: 'Your current password is not right', code: 'current_password_incorrect' });
      return;
    }
    if (new_password === current_password) {
      res.status(400).json({ error: 'Choose a password different from your current one', code: 'new_password_same' });
      return;
    }
    const passwordHash = await hashPassword(new_password);

    // Re-read after the slow bcrypt work, with no await from here to the
    // write: a reset, deactivation or other change that landed meanwhile
    // wins, rather than being overwritten by a check made before it.
    const current = getUserById(userId);
    if (!current || !current.is_active
        || current.password_hash !== user.password_hash
        || current.token_version !== user.token_version) {
      res.status(409).json({ error: 'Your account changed while this was saving. Sign in again.' });
      return;
    }
    // This request's own session (its access token's sid, live when the
    // request came in) must still be live: a logout that ran while the
    // password was hashing ended it, and fresh cookies now would sign the
    // browser back in. If not, nothing changes.
    const sid = req.user!.sid;
    if (typeof sid !== 'string' || !sessionIsLive(sid, userId)) {
      logger.info({ userId }, 'auth: password change refused, this session ended while it was saving');
      res.status(409).json({
        error: "This session has ended, so your password wasn't changed. Sign in again to change it.",
        code: 'session_ended',
      });
      return;
    }
    // Every other session ends (setUserPassword); the user picked this
    // password, so the admin-reset flag clears.
    const { updated, revokedApiTokens } = setUserPassword(userId, passwordHash, {
      revokeApiTokens: revoke_api_tokens === true,
      mustChange: false,
    });
    if (!updated) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    // This browser stays signed in: a new session, whose cookies carry the
    // new version.
    startSession(res, getUserById(userId)!);

    logger.info({ userId, revokedApiTokens }, 'User changed their password');
    audit(req, {
      event: 'password.changed', actorUserId: userId, targetType: 'user', targetId: userId,
      detail: `${revokedApiTokens} API key(s) revoked`,
    });
    res.json({ success: true, revoked_api_tokens: revokedApiTokens });
  }),
);

// GET /api/auth/me
// Also open to a user who must change their password: the client reads the
// flag here to send them to the change-password page.
router.get('/me', authAllowingPasswordChange, (req: Request, res: Response) => {
  const user = getUserById(req.user!.userId);
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  // The safe fields only, never the hash or the token version.
  res.json({
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
    is_active: user.is_active,
    must_change_password: user.must_change_password === 1,
    created_at: user.created_at,
    updated_at: user.updated_at,
  });
});

// GET /api/auth/setup-status
router.get('/setup-status', (_req: Request, res: Response) => {
  const userCount = getUserCount();
  res.json({ needsSetup: userCount === 0, hasSetupToken: setupToken !== null });
});

export default router;
