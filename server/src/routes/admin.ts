import { Router, Request, Response, type Express } from 'express';
import { authMiddleware, adminMiddleware } from '../auth/middleware.js';
import { cookieOnly } from './admin-feedback.js';
import { z } from 'zod';
import {
  getAllUsersForAdmin, getSafeUserById, updateUser, deleteUser,
  getActiveAdminCount, setUserPassword,
  createInviteCode, getAllInviteCodes, deleteInviteCode,
  deleteAllRefreshTokensForUser,
} from '../db/user-queries.js';
import { hashPassword } from '../auth/passwords.js';
import { closeOpenResetRequests } from '../db/password-resets.js';
import { asyncRoute } from '../lib/http-errors.js';
import { pausedBrowserBoxHosts, resumeBrowserBoxHost } from '../scheduler/browser-box.js';
import { logger } from '../logger.js';
import { audit, listAudit, AUDIT_EVENTS } from '../audit/log.js';
import { inviteExpiryInput } from '../lib/utc-time.js';
import { textOf } from '../lib/text-length.js';

const router = Router();

// GET /api/admin/users
router.get('/users', (_req: Request, res: Response) => {
  res.json(getAllUsersForAdmin());
});

// PATCH /api/admin/users/:id
const updateUserSchema = z.object({
  role: z.enum(['admin', 'user']).optional(),
  is_active: z.number().min(0).max(1).optional(),
});

router.patch('/users/:id', (req: Request, res: Response) => {
  const userId = Number(req.params.id);
  const parsed = updateUserSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const existing = getSafeUserById(userId);
  if (!existing) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  if (existing.role === 'admin' && existing.is_active === 1) {
    const wouldLoseAdmin =
      (parsed.data.role && parsed.data.role !== 'admin') ||
      (parsed.data.is_active === 0);

    if (wouldLoseAdmin && getActiveAdminCount() <= 1) {
      res.status(400).json({ error: 'Cannot remove the last active admin' });
      return;
    }
  }

  const updated = updateUser(userId, parsed.data);

  if (parsed.data.is_active === 0) {
    deleteAllRefreshTokensForUser(userId);
    // A reset link must not come back to life if the account is reactivated.
    closeOpenResetRequests(userId);
  }

  // One row per change that took effect.
  const actor = { actorUserId: req.user!.userId, targetType: 'user' as const, targetId: userId };
  if (parsed.data.is_active !== undefined && parsed.data.is_active !== existing.is_active) {
    audit(req, { ...actor, event: parsed.data.is_active === 0 ? 'user.deactivated' : 'user.reactivated' });
  }
  if (parsed.data.role !== undefined && parsed.data.role !== existing.role) {
    audit(req, { ...actor, event: 'user.role_changed', detail: `${existing.role} -> ${parsed.data.role}` });
  }

  res.json(updated);
});

// DELETE /api/admin/users/:id
router.delete('/users/:id', (req: Request, res: Response) => {
  const userId = Number(req.params.id);

  if (userId === req.user!.userId) {
    res.status(400).json({ error: 'Cannot delete your own account' });
    return;
  }

  const existing = getSafeUserById(userId);
  if (!existing) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  if (existing.role === 'admin' && existing.is_active === 1 && getActiveAdminCount() <= 1) {
    res.status(400).json({ error: 'Cannot delete the last active admin' });
    return;
  }

  deleteUser(userId);
  audit(req, { event: 'user.deleted', actorUserId: req.user!.userId, targetType: 'user', targetId: userId });
  res.status(204).send();
});

// POST /api/admin/users/:id/reset-password
const resetPasswordSchema = z.object({
  new_password: textOf(8),
});

// Cookie-only (see mountResetPassword): a leaked admin API key must not be able
// to take over an account, so this is not on the general /api/admin router.
const resetPasswordRouter = Router({ mergeParams: true });

resetPasswordRouter.post('/', asyncRoute(async (req: Request, res: Response) => {
  const userId = Number(req.params.id);
  const parsed = resetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  // Not on your own account: it would end your session and revoke your API
  // keys, and a reset is for someone who can't sign in (Andy, 2026-12-16).
  if (userId === req.user!.userId) {
    res.status(409).json({ error: 'You cannot reset your own password here' });
    return;
  }

  const existing = getSafeUserById(userId);
  if (!existing) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  const passwordHash = await hashPassword(parsed.data.new_password);
  // Account recovery: every session and every API key made with the old
  // password ends now (setUserPassword). The admin knows this password, so
  // the user must pick their own before using anything else.
  const { updated, revokedApiTokens } = setUserPassword(userId, passwordHash, { revokeApiTokens: true, mustChange: true });
  if (!updated) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  // Who reset whose password, never the password itself.
  logger.info({ adminId: req.user!.userId, targetUserId: userId, revokedApiTokens }, 'Admin reset a user password');
  audit(req, {
    event: 'password.admin_reset', actorUserId: req.user!.userId, targetType: 'user', targetId: userId,
    detail: `${revokedApiTokens} API key(s) revoked`,
  });
  res.json({ success: true });
}));

// POST /api/admin/invites
const createInviteSchema = z.object({
  expires_at: inviteExpiryInput.optional(),
});

router.post('/invites', (req: Request, res: Response) => {
  const parsed = createInviteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const invite = createInviteCode(req.user!.userId, parsed.data.expires_at);
  // The invite's id, never its code.
  audit(req, { event: 'invite.created', actorUserId: req.user!.userId, targetType: 'invite', targetId: invite.id, detail: 'by an admin' });
  res.status(201).json(invite);
});

// GET /api/admin/invites
router.get('/invites', (_req: Request, res: Response) => {
  res.json(getAllInviteCodes());
});

// DELETE /api/admin/invites/:id
router.delete('/invites/:id', (req: Request, res: Response) => {
  const deleted = deleteInviteCode(Number(req.params.id));
  if (!deleted) {
    res.status(404).json({ error: 'Invite not found or already used' });
    return;
  }
  res.status(204).send();
});

// GET /api/admin/browser-box/paused: stores the patient browser is backing off from.
router.get('/browser-box/paused', (_req: Request, res: Response) => {
  res.json({ paused_hosts: pausedBrowserBoxHosts(Date.now()) });
});

// POST /api/admin/browser-box/hosts/:host/resume: lift a store's pause now.
router.post('/browser-box/hosts/:host/resume', (req: Request, res: Response) => {
  const host = String(req.params.host).toLowerCase();
  if (!/^[a-z0-9.-]{1,253}$/.test(host)) {
    res.status(400).json({ error: 'Invalid store' });
    return;
  }
  if (!resumeBrowserBoxHost(host, Date.now())) {
    res.status(404).json({ error: 'That store is not paused' });
    return;
  }
  logger.info({ userId: req.user?.userId, host }, 'Admin resumed a paused patient-browser store');
  audit(req, { event: 'browser_box.store_resumed', actorUserId: req.user?.userId ?? null, targetType: 'store', detail: host });
  res.json({ ok: true });
});

// GET /api/admin/audit: the audit log, newest first. Read-only: there is no
// route that edits or deletes a row (and the table refuses UPDATE).
const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  // Past this SQLite can't bind the number (and it is far past any row).
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  event: z.enum(AUDIT_EVENTS).optional(),
  user_id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});

const auditRouter = Router();

auditRouter.get('/', (req: Request, res: Response) => {
  const parsed = auditQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const { limit, offset, event, user_id } = parsed.data;
  // The total (a count over every matching row) only with the first page:
  // the page keeps it while paging through the same filters.
  res.json(listAudit({ limit, offset, event, userId: user_id, withTotal: offset === 0 }));
});

/**
 * Mount the audit log on a session cookie alone, like the feedback inbox and
 * the admin password reset: no API-key middleware, and cookieOnly refuses a
 * key. The log holds every user's sign-in history and IP addresses. An API
 * key is a long-lived secret kept in scripts and the browser extension, none
 * of which need this, so a leaked admin key should not be able to read it.
 * Must come before the general /api/admin mount (see mountResetPassword).
 */
export function mountAdminAudit(app: Express): void {
  app.use('/api/admin/audit', cookieOnly, authMiddleware, adminMiddleware, auditRouter);
}

/**
 * Mount the admin password reset on a session cookie alone: no API-key
 * middleware, and cookieOnly refuses a key. Must come before the general
 * /api/admin mount, whose authMiddleware sets req.user and would make
 * cookieOnly refuse every legitimate request.
 */
export function mountResetPassword(app: Express): void {
  app.use('/api/admin/users/:id/reset-password', cookieOnly, authMiddleware, adminMiddleware, resetPasswordRouter);
}

export default router;
