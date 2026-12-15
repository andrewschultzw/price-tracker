import type { Request, Response, NextFunction } from 'express';
import { findActiveAgentKey, touchAgentKey, type AgentKeyRef } from '../feedback/agent-keys.js';
import { logger } from '../logger.js';

declare global {
  namespace Express {
    interface Request {
      /** Set only by agentKeyMiddleware, on the agent feedback routes. */
      agentKey?: AgentKeyRef;
    }
  }
}

/**
 * The feedback agent's key, from X-Agent-Key. Mounted only on
 * /api/agent/feedback: no other middleware reads this header, and this one
 * never sets req.user, so the key reaches nothing else.
 *
 * Refuses a request that also carries another credential (a cookie, an API
 * key or a bearer token) with a 400, so credentials can't be mixed. Never
 * logs the key; a matched key is logged by its prefix only.
 */
export function agentKeyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const presented = req.header('x-agent-key');
  if (!presented) {
    logger.info({ method: req.method, path: req.baseUrl }, 'feedback: agent call refused, no key');
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (req.header('cookie') !== undefined || req.header('x-api-key') !== undefined || req.header('authorization') !== undefined) {
    logger.info({ method: req.method, path: req.baseUrl }, 'feedback: agent call refused, mixed credentials');
    res.status(400).json({ error: 'Send the agent key alone' });
    return;
  }
  // Something earlier signed this request in as a user: never let the two mix.
  if (req.user) {
    logger.warn({ method: req.method, path: req.baseUrl }, 'feedback: agent call refused, a user is already set');
    res.status(400).json({ error: 'Send the agent key alone' });
    return;
  }
  const key = findActiveAgentKey(presented);
  if (!key) {
    logger.info({ method: req.method, path: req.baseUrl }, 'feedback: agent call refused, unknown or revoked key');
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  touchAgentKey(key.id);
  req.agentKey = key;
  next();
}
