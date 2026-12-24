/**
 * The admin's feedback inbox (feedback design, PR 3).
 *
 *   GET  /api/admin/feedback              ?status&limit&offset -> { counts, total, items }
 *   GET  /api/admin/feedback/:id          -> the item, its screenshots and its events | 404
 *   POST /api/admin/feedback/:id/status   { status, note? } -> the item | 400 | 404 | 409 { error, allowed }
 *   /api/admin/feedback/agent-keys        the agent keys (createAgentKeysRouter below)
 *
 * Admin only, by session cookie only. Like the user routes (routes/feedback.ts)
 * this is mounted without the API-key middleware, and cookieOnly refuses an
 * API key wherever it sits relative to the general /api/admin mount: agent
 * access is its own design. Screenshots are served by the owner-or-admin route in feedback.ts.
 *
 * Feedback text comes from strangers: it is returned as data, never logged.
 */
import type express from 'express';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { authMiddleware, adminMiddleware } from '../auth/middleware.js';
import { logger } from '../logger.js';
import { audit } from '../audit/log.js';
import type { FeedbackStatus } from '../feedback/queries.js';
import { FEEDBACK_STATUSES } from '../feedback/transitions.js';
import { changeFeedbackStatus, feedbackCounts, getFeedbackForAdmin, listFeedbackForAdmin } from '../feedback/admin-queries.js';
import { currentRelease } from '../release/releases.js';
import { MAX_ACTIVE_AGENT_KEYS, createAgentKey, listAgentKeys, revokeAgentKey } from '../feedback/agent-keys.js';
import { textOf } from '../lib/text-length.js';

const NOTE_MAX = 1000;

const statusEnum = z.enum(FEEDBACK_STATUSES as [FeedbackStatus, ...FeedbackStatus[]]);

const statusBody = z.object({
  status: statusEnum,
  note: textOf(0, NOTE_MAX).optional(),
}).strict();

const listQuery = z.object({
  status: statusEnum.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

function idParam(req: Request): number | null {
  const raw = String(req.params.id);
  const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  return n >= 1 ? n : null;
}

/**
 * Agent keys (feedback PR 4), here so they share the inbox's cookie-only guard.
 *
 *   GET  /agent-keys             -> { keys: [{ id, prefix, created_at, last_used_at, revoked_at }] }
 *   POST /agent-keys             -> 201 { id, prefix, key } (the only time the key is shown) | 409 at the limit
 *   POST /agent-keys/:id/revoke  -> { key: summary } | 404
 */
function createAgentKeysRouter(): Router {
  const router = Router();

  router.get('/', (_req: Request, res: Response) => {
    res.json({ keys: listAgentKeys() });
  });

  router.post('/', (req: Request, res: Response) => {
    const adminId = req.user!.userId;
    const created = createAgentKey(adminId);
    if (!created.ok) {
      logger.info({ adminId }, 'feedback: agent key refused, at the limit');
      res.status(409).json({ error: `At most ${MAX_ACTIVE_AGENT_KEYS} agent keys can be active. Revoke one first.` });
      return;
    }
    logger.info({ adminId, keyId: created.id, agentKey: created.prefix }, 'feedback: agent key created');
    // The key's id: never the key.
    audit(req, { event: 'agent_key.created', actorUserId: adminId, targetType: 'agent_key', targetId: created.id });
    res.set('Cache-Control', 'no-store');
    res.status(201).json({ id: created.id, prefix: created.prefix, key: created.key });
  });

  router.post('/:id/revoke', (req: Request, res: Response) => {
    const id = idParam(req);
    const key = id === null ? undefined : revokeAgentKey(id);
    if (!key) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    logger.info({ adminId: req.user!.userId, keyId: key.id, agentKey: key.prefix }, 'feedback: agent key revoked');
    audit(req, { event: 'agent_key.revoked', actorUserId: req.user!.userId, targetType: 'agent_key', targetId: key.id });
    res.json({ key });
  });

  return router;
}

export function createAdminFeedbackRouter(): Router {
  const router = Router();

  // Before /:id, which would otherwise take "agent-keys" as an id.
  router.use('/agent-keys', createAgentKeysRouter());

  router.get('/', (req: Request, res: Response) => {
    const q = listQuery.safeParse(req.query);
    if (!q.success) {
      res.status(400).json({ error: 'Invalid filter' });
      return;
    }
    const { total, items } = listFeedbackForAdmin(q.data);
    res.json({ counts: feedbackCounts(), total, items });
  });

  router.get('/:id', (req: Request, res: Response) => {
    const id = idParam(req);
    const item = id === null ? undefined : getFeedbackForAdmin(id);
    if (!item) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.json({ feedback: item });
  });

  router.post('/:id/status', (req: Request, res: Response) => {
    const id = idParam(req);
    const body = statusBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid status change' });
      return;
    }
    if (id === null) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const note = body.data.note?.trim() || undefined;
    const adminId = req.user!.userId;
    // Marked fixed by hand: fixed in the version being served. When this
    // build's release step failed ("unknown") the served build has no name,
    // and an older release may lack the fix, so fixed_in stays empty.
    const served = currentRelease().version;
    const fixedIn = served === 'unknown' ? undefined : served;
    const result = changeFeedbackStatus(id, body.data.status, note, adminId, fixedIn);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      logger.info({ adminId, feedbackId: id, from: result.from, to: body.data.status }, 'feedback: admin status move refused');
      res.status(409).json({ error: `Feedback cannot move from ${result.from} to ${body.data.status}`, allowed: result.allowed });
      return;
    }
    logger.info(
      { adminId, feedbackId: id, from: result.from, to: result.to, withNote: note !== undefined, ...(result.to === 'fixed' && { fixedIn: fixedIn ?? null }) },
      'feedback: admin changed status',
    );
    res.json({ feedback: getFeedbackForAdmin(id) });
  });

  return router;
}

/**
 * Refuse anything that is not a plain session cookie. authMiddleware skips
 * the cookie check when an earlier middleware already set req.user, so this
 * goes first: moving the mount below the API-key middleware can't let a key in.
 */
export function cookieOnly(req: Request, res: Response, next: NextFunction): void {
  if (req.header('x-api-key') !== undefined || req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
}

/**
 * Mount the admin inbox. Bodies and cookies are parsed by the app-wide
 * express.json() (100kb) and cookieParser(), which run first in app.ts, and
 * errors go to the app's appErrorHandler; the note's 1000-character cap is
 * zod's. Mounting it elsewhere can't let a key in (cookieOnly refuses), but
 * it must stay before the general /api/admin mount: that mount's
 * authMiddleware sets req.user from the cookie, and cookieOnly would then
 * refuse every legitimate inbox request.
 */
export function mountAdminFeedback(app: express.Express, router: Router = createAdminFeedbackRouter()): void {
  app.use('/api/admin/feedback', cookieOnly, authMiddleware, adminMiddleware, router);
}
