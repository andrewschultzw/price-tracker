import { Router, Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import {
  signAccessToken, accessPayloadFor, generateRefreshToken, hashToken,
  setAuthCookies, setAccessCookie, clearAuthCookies,
} from '../auth/tokens.js';
import { graceUserFor, recordRotation, rotationSuccessors } from '../auth/refresh-grace.js';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { authAllowingPasswordChange } from '../auth/middleware.js';
import { CHANGE_PASSWORD_LIMIT } from '../auth/rate-limits.js';
import { cookieOnly } from './admin-feedback.js';
import { asyncRoute } from '../lib/http-errors.js';
import { utcTimePassed } from '../lib/utc-time.js';
import {
  getUserByEmail, getUserById, createUser, getUserCount,
  getInviteByCode, markInviteUsed,
  storeRefreshToken, getRefreshTokenByHash,
  deleteRefreshToken, deleteAllRefreshTokensForUser,
  assignOrphanedTrackersToUser, assignOrphanedSettingsToUser,
  setUserPassword, endAllSessions,
} from '../db/user-queries.js';
import { getSetting } from '../db/queries.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  display_name: z.string().min(1).max(100),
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
router.post('/register', async (req: Request, res: Response) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const { email, password, display_name, invite_code, setup_token: reqSetupToken } = parsed.data;

  const userCount = getUserCount();
  const isFirstUser = userCount === 0;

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
  }

  if (getUserByEmail(email)) {
    res.status(409).json({ error: 'Email already registered' });
    return;
  }

  const passwordHash = await hashPassword(password);
  const user = createUser({
    email,
    password_hash: passwordHash,
    display_name,
    role: isFirstUser ? 'admin' : 'user',
  });

  if (!isFirstUser && invite_code) {
    markInviteUsed(invite_code, user.id);
  }

  if (isFirstUser) {
    const trackers = assignOrphanedTrackersToUser(user.id);
    const settings = assignOrphanedSettingsToUser(user.id);
    logger.info({ userId: user.id, trackers, settings }, 'Assigned orphaned data to admin user');
    setupToken = null;
  }

  const accessToken = signAccessToken(accessPayloadFor(user));
  const refreshToken = generateRefreshToken();
  const expiresAt = new Date(Date.now() + config.jwtRefreshExpiryDays * 24 * 60 * 60 * 1000).toISOString();
  storeRefreshToken(user.id, refreshToken, expiresAt);

  setAuthCookies(res, accessToken, refreshToken);
  res.status(201).json({
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
  });
});

// POST /api/auth/login
router.post('/login', async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid credentials' });
    return;
  }

  const { email, password } = parsed.data;
  const user = getUserByEmail(email);

  if (!user || !await verifyPassword(password, user.password_hash)) {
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
    res.status(401).json({ error: 'Invalid credentials' });
    return;
  }

  const accessToken = signAccessToken(accessPayloadFor(current));
  const refreshToken = generateRefreshToken();
  const expiresAt = new Date(Date.now() + config.jwtRefreshExpiryDays * 24 * 60 * 60 * 1000).toISOString();
  storeRefreshToken(user.id, refreshToken, expiresAt);

  setAuthCookies(res, accessToken, refreshToken);
  res.json({
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
    // After an admin reset: the client goes straight to the change-password page.
    must_change_password: current.must_change_password === 1,
  });
});

// POST /api/auth/logout
// No authMiddleware: the refresh cookie alone identifies the session to end,
// so logging out still works after the 15-minute access token has expired.
// Cookies are cleared only when the request carried one: both are
// SameSite=Strict, so a forged cross-site POST carries neither and cannot
// sign the user out. (Sibling subdomains count as the same site.)
// A renewal that rotated this token in the last 30 seconds may not have
// reached the browser yet; its refresh token is ended too (see
// rotationSuccessors). The access token in that late reply still works
// until it expires (at most 15 minutes): access tokens aren't tied to a
// session. The rotation record is in memory, so a restart, a logout more
// than 30 seconds after the rotation, or the record being pushed out (1000
// rotations in 30 seconds) leaves the replacement refresh token alive.
router.post('/logout', (req: Request, res: Response) => {
  const refreshToken = req.cookies?.refresh_token;
  if (refreshToken) {
    const tokenHash = hashToken(refreshToken);
    const stored = getRefreshTokenByHash(tokenHash);
    if (stored) {
      deleteRefreshToken(stored.id);
    }
    const rotation = rotationSuccessors(tokenHash);
    if (rotation) {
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
  if (refreshToken || req.cookies?.access_token) clearAuthCookies(res);
  res.json({ success: true });
});

// POST /api/auth/refresh
router.post('/refresh', (req: Request, res: Response) => {
  const refreshToken = req.cookies?.refresh_token;
  if (!refreshToken) {
    res.status(401).json({ error: 'No refresh token' });
    return;
  }

  const tokenHash = hashToken(refreshToken);
  const stored = getRefreshTokenByHash(tokenHash);

  if (!stored) {
    // A token rotated moments ago by a parallel renewal (another request in
    // this tab, or another tab): a new access token for the same user, and
    // nothing else, since the browser already holds the new refresh token.
    const graceUserId = graceUserFor(tokenHash, hash => getRefreshTokenByHash(hash) !== undefined);
    if (graceUserId !== null) {
      const graceUser = getUserById(graceUserId);
      if (graceUser && graceUser.is_active) {
        setAccessCookie(res, signAccessToken(accessPayloadFor(graceUser)));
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

  deleteRefreshToken(stored.id);
  const newAccessToken = signAccessToken(accessPayloadFor(user));
  const newRefreshToken = generateRefreshToken();
  const expiresAt = new Date(Date.now() + config.jwtRefreshExpiryDays * 24 * 60 * 60 * 1000).toISOString();
  storeRefreshToken(user.id, newRefreshToken, expiresAt);
  recordRotation(tokenHash, user.id, hashToken(newRefreshToken));

  setAuthCookies(res, newAccessToken, newRefreshToken);
  res.json({ success: true });
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1).max(200),
  new_password: z.string().min(8).max(200),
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
    // This request's own session must still be live: a logout that ran
    // while the password was hashing ended it, and fresh cookies now would
    // sign the browser back in. Its refresh token is stored, or (within the
    // grace window) was just rotated to one that is. If not, nothing changes.
    const presented = req.cookies?.refresh_token;
    const presentedHash = typeof presented === 'string' && presented ? hashToken(presented) : null;
    const sessionLive = presentedHash !== null && (
      getRefreshTokenByHash(presentedHash)?.user_id === userId
      || graceUserFor(presentedHash, hash => getRefreshTokenByHash(hash) !== undefined) === userId
    );
    if (!sessionLive) {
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

    // This browser stays signed in: fresh cookies carrying the new version.
    const fresh = getUserById(userId)!;
    const refreshToken = generateRefreshToken();
    const expiresAt = new Date(Date.now() + config.jwtRefreshExpiryDays * 24 * 60 * 60 * 1000).toISOString();
    storeRefreshToken(userId, refreshToken, expiresAt);
    setAuthCookies(res, signAccessToken(accessPayloadFor(fresh)), refreshToken);

    logger.info({ userId, revokedApiTokens }, 'User changed their password');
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
