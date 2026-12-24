import type { Tracker, TrackerUrlCondition } from '../db/queries.js';
import type { NewReason } from '../alerts/rules.js';
import type { Confidence } from '../ai/confidence.js';
import { logger } from '../logger.js';
import { notifyFetch, sendFailureMessage } from '../net/egress.js';

/**
 * Generic JSON webhook. POSTs a fixed-schema JSON body to any user-supplied
 * URL — intended as an escape hatch for Home Assistant, Slack incoming
 * webhooks, n8n, Mattermost, custom bots, etc. Users who need to reshape the
 * payload should put something like n8n between us and their destination.
 *
 * Payload schema:
 *   {
 *     "event": "price_drop" | "tracker_error" | "test",
 *     "tracker": { "id", "name", "url", "threshold_price" },
 *     "current_price": number | null,
 *     "savings": number | null,     // price_drop only
 *     "price_unconfirmed": boolean, // price_drop only: read from the whole page, far from the usual price
 *     "reasons": [{ "rule", "text", "compared_with" }],
 *                                   // price_drop only, and only when one of these is a reason:
 *                                   // "below_usual" (X% below its usual price), "any_drop"
 *     "error": string | null,       // tracker_error only
 *     "consecutive_failures": number | null,
 *     "timestamp": ISO-8601 string
 *   }
 */

function assertWebhookUrl(url: string): void {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Webhook URL must be http or https');
  }
}

export async function sendGenericPriceAlert(
  tracker: Tracker,
  currentPrice: number,
  webhookUrl: string,
  aiCommentary?: string | null,
  confidence?: Confidence | null,
  condition?: TrackerUrlCondition | null,
  low?: { tier: string; context: string } | null,
  // The price's store's currency (lib/currency.ts); every amount here is in it.
  currency: string = 'USD',
  // A held read (notifications/held-read.ts): sent as price_unconfirmed.
  held: boolean = false,
  // The newer rules it is sent for (alerts/rules.ts), besides a target or `low`.
  news: NewReason[] = [],
): Promise<boolean> {
  // Record-low alerts (phase 1) fire without a threshold; so do the newer rules'.
  if (!tracker.threshold_price && !low && news.length === 0) return false;

  try {
    assertWebhookUrl(webhookUrl);
    const payload = {
      // 'price_drop' kept for record lows too — downstream consumers branch
      // on the additive record_low field, not a new event name, so existing
      // automations keep working.
      event: 'price_drop' as const,
      tracker: {
        id: tracker.id,
        name: tracker.name,
        url: tracker.url,
        threshold_price: tracker.threshold_price,
      },
      current_price: currentPrice,
      // Additive: the ISO 4217 code every amount here is in (the store's).
      currency,
      // Top-level so downstream automations (Home Assistant, n8n) can branch
      // on warehouse/refurb/open-box without parsing free-form text. Always
      // present — defaults to 'new' so consumers don't have to handle null.
      condition: condition ?? 'new',
      savings: tracker.threshold_price
        ? Number((tracker.threshold_price - currentPrice).toFixed(2))
        : null,
      // Additive (phase 1): null on plain threshold alerts.
      record_low: low ? { tier: low.tier, context: low.context } : null,
      error: null,
      consecutive_failures: null,
      ai_commentary: aiCommentary || null,
      confidence: confidence ? { level: confidence.level, reasons: confidence.reasons } : null,
      // Additive: true when the price was read from the whole page and is far
      // from the store's usual listed price, so the page may no longer show
      // the product (notifications/held-read.ts).
      price_unconfirmed: held,
      // Additive, and only there when a newer rule is among the reasons.
      ...(news.length > 0 ? { reasons: news.map(n => ({ rule: n.rule, text: n.text, compared_with: n.comparedWith })) } : {}),
      timestamp: new Date().toISOString(),
    };

    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      // Status and reply length only: a receiver can echo the payload (tracker name, a buy link).
      logger.error(
        { status: response.status, replyLength: (await response.text()).length, trackerId: tracker.id },
        'Generic webhook price alert failed',
      );
      return false;
    }

    logger.info({ trackerId: tracker.id, price: currentPrice }, 'Generic webhook price alert sent');
    return true;
  } catch (err) {
    logger.error({ err, trackerId: tracker.id }, 'Generic webhook request failed');
    return false;
  }
}

export async function sendGenericErrorAlert(
  tracker: Tracker,
  error: string,
  webhookUrl: string,
): Promise<boolean> {
  try {
    assertWebhookUrl(webhookUrl);
    const payload = {
      event: 'tracker_error' as const,
      tracker: {
        id: tracker.id,
        name: tracker.name,
        url: tracker.url,
        threshold_price: tracker.threshold_price,
      },
      current_price: tracker.last_price,
      savings: null,
      error,
      consecutive_failures: tracker.consecutive_failures,
      timestamp: new Date().toISOString(),
    };
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return response.ok;
  } catch (err) {
    logger.error({ err, trackerId: tracker.id }, 'Generic webhook error alert failed');
    return false;
  }
}

import type { Project as ProjectType3, BasketState as BasketStateType3, BasketMember as BasketMemberType3 } from '../projects/types.js';

export async function sendGenericBasketAlert(
  project: ProjectType3,
  basket: BasketStateType3,
  members: BasketMemberType3[],
  webhookUrl: string,
  aiCommentary?: string | null,
): Promise<boolean> {
  if (basket.total === null) return false;
  try {
    assertWebhookUrl(webhookUrl);
    const payload = {
      event: 'bundle_ready' as const,
      project: {
        id: project.id, name: project.name,
        target_total: project.target_total, status: project.status,
      },
      basket: {
        total: basket.total,
        target_total: basket.target_total,
        savings: project.target_total - basket.total,
        item_count: basket.item_count,
        // Additive: the ISO 4217 code of every amount here (all the items').
        currency: basket.currency ?? 'USD',
      },
      members: members.map(m => ({
        tracker_id: m.tracker_id,
        tracker_name: m.tracker_name,
        last_price: m.last_price,
        // Additive: the label of the store that price is from.
        condition: m.price_condition,
        per_item_ceiling: m.per_item_ceiling,
        ai_verdict_tier: m.ai_verdict_tier,
      })),
      ai_commentary: aiCommentary ?? null,
    };
    const resp = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return resp.ok;
  } catch (err) {
    logger.error({ err, projectId: project.id }, 'Generic webhook basket alert failed');
    return false;
  }
}

/**
 * Send a purchase-arm notification to a generic webhook. `body` is the
 * canonical plaintext from `purchaseArmContent()` in purchase-arm.ts.
 */
export async function sendGenericPurchaseArm(
  trackerName: string,
  currentPrice: number,
  threshold: number,
  buyUrl: string,
  webhookUrl: string,
  body: string,
  trackerId: number,
): Promise<boolean> {
  try {
    assertWebhookUrl(webhookUrl);
    const payload = {
      event: 'purchase_arm' as const,
      tracker: trackerName,
      price: currentPrice,
      threshold,
      buy_url: buyUrl,
      body,
      timestamp: new Date().toISOString(),
    };
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      // Status and reply length only: a receiver can echo the payload (tracker name, a buy link).
      logger.error(
        { status: response.status, replyLength: (await response.text()).length, trackerId },
        'Generic webhook purchase arm failed',
      );
      return false;
    }
    logger.info({ trackerId, price: currentPrice }, 'Generic webhook purchase arm sent');
    return true;
  } catch (err) {
    logger.error({ err, trackerId }, 'Generic webhook purchase arm request failed');
    return false;
  }
}

/** Digest delivery (phase 3): additive event type 'weekly_digest'. */
export async function sendGenericDigest(
  webhookUrl: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  try {
    assertWebhookUrl(webhookUrl);
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'weekly_digest', ...payload, timestamp: new Date().toISOString() }),
    });
    if (!response.ok) {
      logger.error({ status: response.status }, 'Generic webhook digest failed');
      return false;
    }
    logger.info('Generic webhook digest sent');
    return true;
  } catch (err) {
    logger.error({ err }, 'Generic webhook digest request failed');
    return false;
  }
}

export async function testGenericWebhook(webhookUrl: string): Promise<{ ok: boolean; error?: string }> {
  try {
    assertWebhookUrl(webhookUrl);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'test',
        message: 'Price Tracker test notification',
        timestamp: new Date().toISOString(),
      }),
    });
    if (!response.ok) {
      const body = await response.text();
      return { ok: false, error: `Webhook returned ${response.status}: ${body.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: sendFailureMessage(err, 'webhook') };
  }
}
