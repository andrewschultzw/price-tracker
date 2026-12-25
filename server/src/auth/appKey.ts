import type { Request, Response, NextFunction } from 'express';
import { findWorkingAppKey, touchAppKey, type AppKeyRef } from '../app-keys/keys.js';
import { logger } from '../logger.js';

declare global {
  namespace Express {
    interface Request {
      /** Set only by appKeyMiddleware. */
      appKey?: AppKeyRef;
    }
  }
}

/**
 * An app key, from X-App-Key (app-keys/keys.ts). No other middleware reads
 * this header, and this one never sets req.user, so a key reaches only the
 * routes it is put in front of.
 *
 * Refuses a request that also carries another credential, so they can't be
 * mixed. The answer is the same whatever is wrong with the key; the log says
 * which key (its id) and why, never the key or its name.
 */
export function appKeyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const presented = req.header('x-app-key');
  if (!presented) {
    logger.info({ method: req.method, path: req.baseUrl }, 'app key: call refused, no key');
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const others = ['cookie', 'authorization', 'x-api-key', 'x-agent-key'];
  if (req.user || others.some(name => req.header(name) !== undefined)) {
    logger.info({ method: req.method, path: req.baseUrl }, 'app key: call refused, mixed credentials');
    res.status(400).json({ error: 'Send the app key alone' });
    return;
  }
  const found = findWorkingAppKey(presented);
  if ('refused' in found) {
    logger.info({ method: req.method, path: req.baseUrl, reason: found.refused, appKeyId: found.id }, 'app key: call refused');
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  touchAppKey(found.id);
  req.appKey = found;
  next();
}
