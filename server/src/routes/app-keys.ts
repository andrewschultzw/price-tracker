import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { APP_KEY_NAME_MAX, createAppKey, listAppKeys, MAX_ACTIVE_APP_KEYS, revokeAppKey } from '../app-keys/keys.js';
import { audit } from '../audit/log.js';
import { authMiddleware } from '../auth/middleware.js';
import { plainName } from '../lib/plain-name.js';
import { textOf } from '../lib/text-length.js';
import { logger } from '../logger.js';
import { cookieOnly } from './admin-feedback.js';

/**
 * A signed-in user's own app keys (app-keys/keys.ts): list, make, revoke.
 * Logs and audit rows name a key by its id, never by its name or itself.
 */
const router = Router();

const createSchema = z.object({
  name: textOf(1, APP_KEY_NAME_MAX).transform(plainName).refine(n => n !== '', 'Give it a name'),
});

router.get('/', (req: Request, res: Response) => {
  res.json({ keys: listAppKeys(req.user!.userId) });
});

router.post('/', (req: Request, res: Response) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const userId = req.user!.userId;
  const made = createAppKey(userId, parsed.data.name);
  if (!made.ok) {
    res.status(409).json({ error: `You can have ${MAX_ACTIVE_APP_KEYS} app keys. Revoke one first.` });
    return;
  }
  logger.info({ userId, appKeyId: made.summary.id }, 'app key made');
  audit(req, { event: 'app_key.created', actorUserId: userId, targetType: 'app_key', targetId: made.summary.id });
  // The one time the key itself is sent.
  res.status(201).set('Cache-Control', 'no-store').json({ ...made.summary, key: made.key });
});

router.post('/:id/revoke', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const revoked = revokeAppKey(Number(req.params.id), userId);
  if (!revoked) {
    res.status(404).json({ error: 'App key not found' });
    return;
  }
  if (revoked.changed) {
    logger.info({ userId, appKeyId: revoked.key.id }, 'app key revoked');
    audit(req, { event: 'app_key.revoked', actorUserId: userId, targetType: 'app_key', targetId: revoked.key.id });
  }
  res.json(revoked.key);
});

/** Only a real sign-in manages keys: a request that carries any key is refused, even with a session. */
function noKeys(req: Request, res: Response, next: NextFunction): void {
  if (req.header('x-app-key') !== undefined || req.header('x-agent-key') !== undefined) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  cookieOnly(req, res, next);
}

/** Before the general /api/settings mount, whose middleware takes API keys and sets req.user. */
export function mountAppKeys(app: express.Express): void {
  app.use('/api/settings/app-keys', noKeys, authMiddleware, router);
}
