import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  upsertWebPushSubscription,
  getActiveWebPushSubscriptionsForUser,
  getWebPushSubscriptionById,
  deleteWebPushSubscription,
} from '../db/queries.js';
import { deriveDeviceLabel } from '../lib/device-label.js';
import { logger } from '../logger.js';
import { asyncRoute } from '../lib/http-errors.js';
import { assertAllowedUrl, EgressBlockedError, NOT_ALLOWED, policyForRole, withEgressPolicy } from '../net/egress.js';
import { testLimits } from '../notifications/test-limits.js';
import { sendWebPushTest } from '../notifications/web-push.js';
import { textOf } from '../lib/text-length.js';

const router = Router();

function endpointHost(endpoint: string): string {
  try { return new URL(endpoint).hostname; } catch { return 'unknown'; }
}

const SubscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
  device_label: textOf(0, 120).optional(),
});

// POST /api/web-push/subscribe
router.post('/subscribe', asyncRoute(async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const parsed = SubscribeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'invalid_body', details: parsed.error.flatten() });
  }
  // Push services are public https endpoints. Sends are checked again
  // (notifications/web-push.ts); this tells the user now.
  try {
    if (!parsed.data.endpoint.startsWith('https://')) {
      // No host: an odd scheme's "host" is whatever was typed.
      throw new EgressBlockedError('', '', 'push endpoint not https');
    }
    // Push services have plain host names. Anything else (";", quotes,
    // braces...) can read as a different host to web-push's URL parser.
    // Such a host isn't logged either: it is raw text, not a real name.
    const host = endpointHost(parsed.data.endpoint);
    if (!/^[a-z0-9.-]+$/i.test(host) && !/^\[[0-9a-f:.]+\]$/i.test(host)) {
      throw new EgressBlockedError('', '', 'push endpoint host is not a plain name');
    }
    await assertAllowedUrl(parsed.data.endpoint, policyForRole(req.user?.role));
  } catch (err) {
    if (!(err instanceof EgressBlockedError)) throw err;
    logger.warn({ user_id: userId, endpoint_host: err.host, reason: err.reason }, 'web_push_subscribe_refused');
    return res.status(400).json({ error: NOT_ALLOWED });
  }
  const ua = (req.get('user-agent') || '').slice(0, 500);
  const label = parsed.data.device_label?.slice(0, 120) || deriveDeviceLabel(ua);
  const id = upsertWebPushSubscription({
    user_id: userId,
    endpoint: parsed.data.endpoint,
    p256dh_key: parsed.data.keys.p256dh,
    auth_key: parsed.data.keys.auth,
    device_label: label,
    user_agent: ua || null,
  });
  if (id === null) {
    // The endpoint is stored for another user: refused, and their row is
    // left as it was. Ids and host only, never the endpoint (a secret URL).
    logger.warn(
      { user_id: userId, endpoint_host: endpointHost(parsed.data.endpoint) },
      'web_push_subscribe_refused_other_user',
    );
    return res.status(409).json({ error: 'Push is set up on this browser for another account. Reload the page, then turn it on again.' });
  }
  const sub = getWebPushSubscriptionById(id);
  // Ids and host only: the device label is the user's own name for it.
  logger.info({
    user_id: userId,
    subscription_id: id,
    endpoint_host: endpointHost(parsed.data.endpoint),
  }, 'web_push_subscribe');
  res.status(201).json({
    id: sub!.id,
    device_label: sub!.device_label,
    created_at: sub!.created_at,
    last_used_at: sub!.last_used_at,
  });
}));

// GET /api/web-push/devices — keys redacted
router.get('/devices', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const subs = getActiveWebPushSubscriptionsForUser(userId);
  res.json(subs.map(s => ({
    id: s.id,
    device_label: s.device_label,
    created_at: s.created_at,
    last_used_at: s.last_used_at,
  })));
});

// POST /api/web-push/subscriptions/:id/test: a test notification to one of
// the user's own devices. Limited like test emails.
router.post('/subscriptions/:id/test', (req: Request, res: Response, next: NextFunction) => {
  const sub = getWebPushSubscriptionById(Number(req.params.id));
  if (!sub || sub.user_id !== req.user!.userId) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  next();
}, ...testLimits('push'), asyncRoute(async (req: Request, res: Response) => {
  const result = await withEgressPolicy(
    policyForRole(req.user?.role),
    () => sendWebPushTest(Number(req.params.id), req.user!.userId),
  );
  res.json({ success: result.ok, error: result.error });
}));

// DELETE /api/web-push/subscriptions/:id
router.delete('/subscriptions/:id', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const id = Number(req.params.id);
  const sub = getWebPushSubscriptionById(id);
  if (!sub || sub.user_id !== userId) {
    return res.status(404).json({ error: 'not_found' });
  }
  deleteWebPushSubscription(id);
  logger.info({ user_id: userId, subscription_id: id }, 'web_push_unsubscribe');
  res.status(204).send();
});

export default router;
