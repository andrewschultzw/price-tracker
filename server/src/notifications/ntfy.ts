import type { Tracker, TrackerUrlCondition } from '../db/queries.js';
import type { Confidence } from '../ai/confidence.js';
import { logger } from '../logger.js';
import { notifyFetch, sendFailureMessage } from '../net/egress.js';
import { formatPriceWithCondition, memberPrice } from './condition-label.js';
import { formatMoney } from '../lib/currency.js';
import { reasonHeading } from './alert-reason.js';
import { HELD_READ_LINE, HELD_READ_NTFY_PREFIX } from './held-read.js';

function ntfyTitlePrefix(level: Confidence['level']): string {
  if (level === 'HIGH') return '[STRONG] ';
  if (level === 'MEDIUM') return '[GOOD] ';
  return '';
}

/**
 * ntfy has two publish APIs:
 *
 *   1. Per-topic URL with metadata in HTTP headers
 *      (POST https://ntfy.sh/my-topic with Title: / Priority: / etc headers)
 *
 *   2. JSON publish: POST to the instance root with { topic, title, message,
 *      priority, tags, click } in the JSON body.
 *
 * We use (2). Rationale: HTTP header values must be ASCII per RFC 7230, and
 * Node's fetch rejects non-ASCII header values at the client side before the
 * request is even sent. Any tracker name with an emoji, accented letter, or
 * em-dash would cause a silent failure with approach (1). The JSON body is
 * UTF-8 safe.
 *
 * Users paste a topic URL like `https://ntfy.sh/my-topic`. We split that into
 * a base (https://ntfy.sh) and a topic (my-topic) so the JSON publish can
 * target the right instance without a second input.
 *
 * See https://docs.ntfy.sh/publish/#publish-as-json
 */

interface NtfyTarget {
  base: string;
  topic: string;
}

function parseNtfyUrl(url: string): NtfyTarget {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('ntfy URL must be http or https');
  }
  // Strip leading/trailing slashes from the path; ntfy topic is whatever is
  // left. Reject empty topics (bare server URL with no topic).
  const topic = u.pathname.replace(/^\/+|\/+$/g, '');
  if (!topic) {
    throw new Error('ntfy URL is missing a topic (e.g. https://ntfy.sh/my-topic)');
  }
  if (topic.includes('/')) {
    throw new Error('ntfy URL contains nested path segments; expected a single topic name');
  }
  return { base: `${u.protocol}//${u.host}`, topic };
}

interface NtfyPayload {
  topic: string;
  title?: string;
  message: string;
  priority?: number;
  tags?: string[];
  click?: string;
}

/**
 * A failed publish. `error` is shown to the user on a test send; with an
 * HTTP answer it quotes the receiver's reply, so it is never logged.
 */
interface PublishFailure {
  ok: false;
  error: string;
  /** Set when the receiver answered. */
  status?: number;
  replyLength?: number;
}

/** What to log about a failed publish: the status and reply length, or the (generic) send failure. */
function logFields(r: PublishFailure): Record<string, unknown> {
  return r.status === undefined ? { error: r.error } : { status: r.status, replyLength: r.replyLength };
}

async function publish(
  base: string,
  payload: NtfyPayload,
  token?: string,
): Promise<{ ok: true } | PublishFailure> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    // Optional Bearer auth for self-hosted ntfy instances with
    // auth-default-access=deny-all (our schultzsolutions.tech deployment).
    // Public ntfy.sh with an unguessable topic works without a token, so
    // we only send the header when a token is actually provided.
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const response = await notifyFetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const body = await response.text();
      // The reply's text is for the test-send's owner only (error): logs get
      // its status and length (logFields), as a receiver can echo the payload.
      return {
        ok: false,
        error: `ntfy returned ${response.status}: ${body.slice(0, 200)}`,
        status: response.status,
        replyLength: body.length,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: sendFailureMessage(err, 'ntfy') };
  }
}

export async function sendNtfyPriceAlert(
  tracker: Tracker,
  currentPrice: number,
  ntfyUrl: string,
  ntfyToken?: string,
  aiCommentary?: string | null,
  confidence?: Confidence | null,
  condition?: TrackerUrlCondition | null,
  low?: { tier: string; context: string } | null,
  // The price's store's currency (lib/currency.ts); every amount here is in it.
  currency: string = 'USD',
  // A held read (notifications/held-read.ts): marked "check the page", no deal badge.
  held: boolean = false,
): Promise<boolean> {
  // Record-low alerts (phase 1) are the one class that fires without a
  // threshold; everything else still requires one.
  if (!tracker.threshold_price && !low) return false;

  let target: NtfyTarget;
  try {
    target = parseNtfyUrl(ntfyUrl);
  } catch (err) {
    logger.error({ err, trackerId: tracker.id }, 'Invalid ntfy URL');
    return false;
  }

  // formatPriceWithCondition tags non-'new' conditions: "Now $239 (Warehouse)".
  // A record low can be above the target: then there is nothing saved on it.
  const saved = tracker.threshold_price && currentPrice <= tracker.threshold_price
    ? `, save ${formatMoney(tracker.threshold_price - currentPrice, currency)}` : '';
  const baseMessage = tracker.threshold_price
    ? `Now ${formatPriceWithCondition(currentPrice, condition, currency)} (target ${formatMoney(tracker.threshold_price, currency)}${saved})`
    : `Now ${formatPriceWithCondition(currentPrice, condition, currency)}`;
  const messageParts: string[] = held ? [HELD_READ_LINE, baseMessage] : [baseMessage];
  if (low) messageParts.push(`${low.tier === 'back_in_stock' ? '📦' : '📉'} ${low.context}`);
  if (aiCommentary) messageParts.push(aiCommentary);
  if (confidence && confidence.reasons.length > 0) {
    messageParts.push(confidence.reasons.join(' · '));
  }
  const message = messageParts.join('\n\n');

  const titlePrefix = held ? HELD_READ_NTFY_PREFIX : confidence ? ntfyTitlePrefix(confidence.level) : '';
  const result = await publish(target.base, {
    topic: target.topic,
    title: low && !tracker.threshold_price
      ? `${titlePrefix}${reasonHeading(low.tier)}: ${tracker.name}`
      : `${titlePrefix}Price Drop: ${tracker.name}`,
    message,
    priority: 4,
    tags: ['tada', 'money_with_wings'],
    click: tracker.url,
  }, ntfyToken);

  if (!result.ok) {
    logger.error({ ...logFields(result), trackerId: tracker.id }, 'ntfy price alert failed');
    return false;
  }
  logger.info({ trackerId: tracker.id, price: currentPrice }, 'ntfy price alert sent');
  return true;
}

/** Digest delivery (phase 3): arbitrary title+body through the same JSON publish path. */
export async function sendNtfyDigest(
  title: string,
  message: string,
  ntfyUrl: string,
  ntfyToken?: string,
  click?: string,
): Promise<boolean> {
  let target: NtfyTarget;
  try {
    target = parseNtfyUrl(ntfyUrl);
  } catch (err) {
    logger.error({ err }, 'Invalid ntfy URL for digest');
    return false;
  }
  const result = await publish(target.base, {
    topic: target.topic,
    title,
    message,
    priority: 3,
    tags: ['newspaper'],
    click,
  }, ntfyToken);
  if (!result.ok) {
    logger.error(logFields(result), 'ntfy digest failed');
    return false;
  }
  logger.info('ntfy digest sent');
  return true;
}

export async function sendNtfyErrorAlert(
  tracker: Tracker,
  error: string,
  ntfyUrl: string,
  itemUrl: string,
  ntfyToken?: string,
): Promise<boolean> {
  let target: NtfyTarget;
  try {
    target = parseNtfyUrl(ntfyUrl);
  } catch (err) {
    logger.error({ err, trackerId: tracker.id }, 'Invalid ntfy URL');
    return false;
  }

  const result = await publish(target.base, {
    topic: target.topic,
    title: `Can't check the price: ${tracker.name}`,
    message: error.slice(0, 300),
    priority: 3,
    tags: ['warning'],
    click: itemUrl,
  }, ntfyToken);

  if (!result.ok) {
    logger.error({ ...logFields(result), trackerId: tracker.id }, 'ntfy error alert failed');
    return false;
  }
  return true;
}

import type { Project as ProjectType, BasketState as BasketStateType, BasketMember as BasketMemberType } from '../projects/types.js';

export async function sendNtfyBasketAlert(
  project: ProjectType,
  basket: BasketStateType,
  members: BasketMemberType[],
  ntfyUrl: string,
  ntfyToken?: string,
  aiCommentary?: string | null,
): Promise<boolean> {
  if (basket.total === null) return false;
  let target: NtfyTarget;
  try {
    target = parseNtfyUrl(ntfyUrl);
  } catch (err) {
    logger.error({ err, projectId: project.id }, 'Invalid ntfy URL');
    return false;
  }
  // Every amount in the basket's currency (one per basket; projects/basket.ts).
  const c = basket.currency ?? 'USD';
  const memberLines = members
    .map(m => `• ${m.tracker_name} — ${memberPrice(m, c)}`)
    .join('\n');
  const baseBody = `Total: ${formatMoney(basket.total, c)} (target ${formatMoney(project.target_total, c)}, savings ${formatMoney(project.target_total - basket.total, c)})\n\n${memberLines}`;
  const message = aiCommentary ? `${baseBody}\n\n${aiCommentary}` : baseBody;

  const result = await publish(target.base, {
    topic: target.topic,
    title: `Project ready: ${project.name}`,
    message,
    priority: 4,
    tags: ['tada', 'money_with_wings'],
  }, ntfyToken);

  if (!result.ok) {
    logger.error({ ...logFields(result), projectId: project.id }, 'ntfy basket alert failed');
    return false;
  }
  logger.info({ projectId: project.id, total: basket.total }, 'ntfy basket alert sent');
  return true;
}

export async function sendNtfyPurchaseArm(
  trackerName: string,
  currentPrice: number,
  threshold: number,
  buyUrl: string,
  ntfyUrl: string,
  ntfyToken: string | undefined,
  trackerId: number,
): Promise<boolean> {
  let target: NtfyTarget;
  try {
    target = parseNtfyUrl(ntfyUrl);
  } catch (err) {
    logger.error({ err, trackerId }, 'Invalid ntfy URL for purchase-arm');
    return false;
  }

  const result = await publish(target.base, {
    topic: target.topic,
    title: `Ready to buy: ${trackerName}`,
    message: `${trackerName} hit ${formatMoney(currentPrice)} (your target ${formatMoney(threshold)}). Tap to buy it yourself on Amazon.`,
    priority: 4,
    tags: ['shopping_cart'],
    click: buyUrl,
  }, ntfyToken);

  if (!result.ok) {
    logger.error({ ...logFields(result), trackerId }, 'ntfy purchase-arm failed');
    return false;
  }
  logger.info({ trackerId, price: currentPrice }, 'ntfy purchase-arm sent');
  return true;
}

/**
 * Unlike the price/error alerts, the test function returns the actual error
 * string so the Settings page can display it instead of a bare "Failed".
 */
export async function testNtfyWebhook(
  ntfyUrl: string,
  ntfyToken?: string,
): Promise<{ ok: boolean; error?: string }> {
  let target: NtfyTarget;
  try {
    target = parseNtfyUrl(ntfyUrl);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }

  const result = await publish(target.base, {
    topic: target.topic,
    title: 'Price Tracker - Test Notification',
    message: 'ntfy is wired up and working correctly.',
    priority: 3,
    tags: ['white_check_mark'],
  }, ntfyToken);

  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true };
}
