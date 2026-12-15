/**
 * The feedback agent's API (feedback design §7, PR 4).
 *
 *   GET  /api/agent/feedback                               -> { feedback: [...] } approved and in_progress only
 *   GET  /api/agent/feedback/:id                           -> { feedback } | 404
 *   GET  /api/agent/feedback/:id/attachments/:fileId       -> the screenshot | 404
 *   POST /api/agent/feedback/:id/status  { status }        -> { feedback } | 400 | 403 | 404
 *
 * By X-Agent-Key only (agentKeyMiddleware), 120 requests a minute per key.
 * Items in any other status are 404, so they can't be probed. The only
 * moves are approved -> in_progress and back; anything else is 403.
 *
 * Feedback is text from strangers: it is returned as JSON data, with no
 * submitter identity, and never logged. Logs carry the key's prefix, the
 * route and the feedback id.
 */
import type express from 'express';
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { agentKeyMiddleware } from '../auth/agentKey.js';
import { logger } from '../logger.js';
import type { FeedbackStatus } from '../feedback/queries.js';
import { FEEDBACK_STATUSES } from '../feedback/transitions.js';
import { FILE_ID } from '../feedback/storage.js';
import {
  agentMaySeeAttachment, changeFeedbackStatusAsAgent, getFeedbackForAgent, listFeedbackForAgent,
} from '../feedback/agent-queries.js';
import { sendScreenshot } from './feedback.js';

export const AGENT_REQUESTS_PER_MINUTE = 120;

const statusBody = z.object({
  status: z.enum(FEEDBACK_STATUSES as [FeedbackStatus, ...FeedbackStatus[]]),
}).strict();

function idParam(req: Request): number | null {
  const raw = String(req.params.id);
  const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  return n >= 1 ? n : null;
}

/** One line per agent call: the key's prefix, the route and the feedback id. Never the key or the text. */
function logCall(req: Request, feedbackId: number | null, status: number, extra: Record<string, unknown> = {}): void {
  logger.info(
    { agentKey: req.agentKey?.prefix, route: `${req.method} ${req.baseUrl}${req.route?.path ?? ''}`, feedbackId, status, ...extra },
    'feedback: agent call',
  );
}

function notFound(req: Request, res: Response, feedbackId: number | null): void {
  logCall(req, feedbackId, 404);
  res.status(404).json({ error: 'Not found' });
}

export function createAgentFeedbackRouter(): Router {
  const router = Router();

  // After the key check: counted per key, in memory.
  router.use(rateLimit({
    windowMs: 60 * 1000,
    limit: AGENT_REQUESTS_PER_MINUTE,
    keyGenerator: req => `agent:${req.agentKey!.id}`,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      logger.info({ agentKey: req.agentKey?.prefix, method: req.method, path: req.baseUrl }, 'feedback: agent rate limited');
      res.status(429).json({ error: 'Too many requests' });
    },
  }));

  router.get('/', (req: Request, res: Response) => {
    const feedback = listFeedbackForAgent();
    logCall(req, null, 200, { items: feedback.length });
    res.set('Cache-Control', 'no-store');
    res.json({ feedback });
  });

  router.get('/:id', (req: Request, res: Response) => {
    const id = idParam(req);
    const item = id === null ? undefined : getFeedbackForAgent(id);
    if (!item) return notFound(req, res, id);
    logCall(req, id, 200);
    res.set('Cache-Control', 'no-store');
    res.json({ feedback: item });
  });

  router.get('/:id/attachments/:fileId', (req: Request, res: Response) => {
    const id = idParam(req);
    const fileId = String(req.params.fileId);
    if (id === null || !FILE_ID.test(fileId) || !agentMaySeeAttachment(id, fileId)) return notFound(req, res, id);
    sendScreenshot(res, fileId, id, status => logCall(req, id, status, { fileId }));
  });

  router.post('/:id/status', (req: Request, res: Response) => {
    const id = idParam(req);
    const body = statusBody.safeParse(req.body);
    if (!body.success) {
      logCall(req, id, 400);
      res.status(400).json({ error: 'Invalid status change' });
      return;
    }
    if (id === null) return notFound(req, res, id);
    const to = body.data.status;
    const result = changeFeedbackStatusAsAgent(id, to, req.agentKey!.prefix);
    if (!result.ok) {
      if (result.reason === 'not_found') return notFound(req, res, id);
      logCall(req, id, 403, { from: result.from, to });
      res.status(403).json({ error: `The agent cannot move feedback from ${result.from} to ${to}`, allowed: result.allowed });
      return;
    }
    logCall(req, id, 200, { from: result.from, to: result.to });
    res.json({ feedback: getFeedbackForAgent(id) });
  });

  // Anything else under the agent mount is a JSON 404, not the app's page.
  router.use((req: Request, res: Response) => notFound(req, res, null));

  return router;
}

/**
 * Mount the agent API. Its own chain: no API-key or cookie middleware, and
 * nothing here sets req.user. Call after the app-wide express.json() (the
 * status body is tiny); errors go to the app's appErrorHandler.
 */
export function mountAgentFeedback(app: express.Express, router: Router = createAgentFeedbackRouter()): void {
  app.use('/api/agent/feedback', agentKeyMiddleware, router);
}
