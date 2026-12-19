import { Router, type Express, type Request, type Response, type NextFunction } from 'express';
import { authMiddleware, adminMiddleware } from '../auth/middleware.js';
import { cookieOnly } from './admin-feedback.js';
import { asyncRoute } from '../lib/http-errors.js';
import { isEmailConfigured } from '../config.js';
import { logger } from '../logger.js';
import { audit } from '../audit/log.js';
import { getUserById } from '../db/user-queries.js';
import {
  listResetRequests, countPendingResetRequests, approveResetRequest, revertUnsentApproval,
  markEmailSent, denyResetRequest, type DecisionFailure,
} from '../db/password-resets.js';
import { sendResetEmail } from '../auth/reset-notify.js';

/**
 * The admin side of password resets: list, approve (emails a link to the
 * account's own address), send a new link, deny. Cookie-only (see
 * mountAdminPasswordResets): a leaked admin API key must not be able to send
 * reset links.
 */
const router = Router();

/** POSTs must be JSON, so a plain cross-site form (a sibling subdomain) can't drive them. */
function requireJson(req: Request, res: Response, next: NextFunction): void {
  if (!req.is('application/json')) {
    res.status(415).json({ error: 'Send JSON' });
    return;
  }
  next();
}

const FAILURE: Record<DecisionFailure, [number, string]> = {
  not_found: [404, 'Request not found'],
  conflict: [409, 'This request has already been dealt with'],
  own_request: [400, 'Another admin has to approve a request for your own account'],
};

router.get('/', (req: Request, res: Response) => {
  const which = req.query.status === 'recent' ? 'recent' : 'open';
  res.json(listResetRequests(which));
});

router.get('/count', (_req: Request, res: Response) => {
  res.json({ pending: countPendingResetRequests() });
});

/** Approve (from pending) or send a new link (from approved): mint, email, or put it back. */
function decide(from: 'pending' | 'approved') {
  return asyncRoute(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    const adminId = req.user!.userId;
    if (!Number.isInteger(id) || id <= 0) {
      res.status(404).json({ error: 'Request not found' });
      return;
    }
    if (!isEmailConfigured()) {
      res.status(503).json({ error: "Email isn't set up on this server, so no link can be sent" });
      return;
    }
    const minted = approveResetRequest(id, adminId, from);
    if (!minted.ok) {
      const [status, error] = FAILURE[minted.reason];
      res.status(status).json({ error });
      return;
    }
    const action = from === 'pending' ? 'approved' : 'new link';
    logger.info({ requestId: id, userId: minted.userId, adminId }, `password reset: ${action}`);

    // The account's stored address, read now: never anything from the request.
    const user = getUserById(minted.userId);
    try {
      if (!user) throw new Error('user gone');
      await sendResetEmail(user.email, minted.token, minted.expiresAt);
    } catch (err) {
      const e = err as { code?: unknown; responseCode?: unknown };
      logger.error({ requestId: id, code: e.code, responseCode: e.responseCode }, 'password reset: email failed');
      revertUnsentApproval(id, minted.token);
      // A resend has already replaced the earlier link, so that one is dead too.
      res.status(502).json({
        error: from === 'pending'
          ? "The email couldn't be sent. Nothing changed; try again."
          : "The email couldn't be sent, and the earlier link no longer works. The request is back to waiting for review; try again.",
      });
      return;
    }
    if (!markEmailSent(id, minted.token)) {
      // Denied (or replaced) while the email was on its way: the link in it is dead.
      logger.warn({ requestId: id }, 'password reset: request changed while the email was sending');
      res.status(409).json({ error: 'The request changed while the email was sending, so the emailed link will not work.' });
      return;
    }
    logger.info({ requestId: id }, 'password reset: email sent');
    // The request's id, never the link.
    audit(req, {
      event: 'password_reset.approved', actorUserId: adminId, targetType: 'user', targetId: minted.userId,
      detail: from === 'pending' ? `request ${id}: link emailed` : `request ${id}: new link emailed`,
    });
    res.json({ status: 'approved', expires_at: minted.expiresAt });
  });
}

router.post('/:id/approve', requireJson, decide('pending'));
router.post('/:id/resend', requireJson, decide('approved'));

router.post('/:id/deny', requireJson, (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const adminId = req.user!.userId;
  const result = Number.isInteger(id) && id > 0 ? denyResetRequest(id, adminId) : { ok: false as const, reason: 'not_found' as const };
  if (!result.ok) {
    const [status, error] = FAILURE[result.reason];
    res.status(status).json({ error });
    return;
  }
  logger.info({ requestId: id, userId: result.userId, adminId }, 'password reset: denied');
  audit(req, {
    event: 'password_reset.denied', actorUserId: adminId, targetType: 'user', targetId: result.userId,
    detail: `request ${id}`,
  });
  res.json({ status: 'denied' });
});

/**
 * Mount at /api/admin/password-resets: session cookie only (no API-key
 * middleware, and cookieOnly refuses a key), before the general /api/admin
 * mount, whose authMiddleware would set req.user and make cookieOnly refuse
 * every request.
 */
export function mountAdminPasswordResets(app: Express): void {
  app.use('/api/admin/password-resets', cookieOnly, authMiddleware, adminMiddleware, router);
}
