// server/src/notifications/web-push-send.ts
import webpush from 'web-push';
import { egressFetch, type EgressPolicy } from '../net/egress.js';

// A push service answers with a short status body; anything bigger is wrong.
const MAX_REPLY_BYTES = 64 * 1024;

export interface PushSubscriptionKeys {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** An HTTP failure from the push service, shaped like web-push's own error. */
export class PushSendError extends Error {
  constructor(public statusCode: number, public body: string) {
    super(`push service answered ${statusCode}`);
    this.name = 'PushSendError';
  }
}

/**
 * Send one push. web-push builds the request (encryption, VAPID headers);
 * egressFetch sends it, so the endpoint (user-supplied) gets the same checks
 * as every other notification: the policy on the resolved address, a
 * deadline, a reply size cap, and no redirects followed. Resolves on 2xx;
 * otherwise rejects with PushSendError (statusCode 404/410 = stale).
 */
export async function sendPush(subscription: PushSubscriptionKeys, body: string, policy: EgressPolicy): Promise<void> {
  const details = webpush.generateRequestDetails(subscription, body);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(details.headers)) {
    // egressFetch sets content-length from the body itself.
    if (v === undefined || /^content-length$/i.test(k)) continue;
    headers[k] = String(v);
  }
  const res = await egressFetch(details.endpoint, {
    method: details.method,
    headers,
    body: details.body ?? undefined,
    redirect: 'manual',
    maxBytes: MAX_REPLY_BYTES,
  }, policy);
  if (res.status < 200 || res.status > 299) {
    throw new PushSendError(res.status, await res.text());
  }
}
