import type { Tracker, TrackerUrlCondition } from '../db/queries.js';
import type { Confidence } from '../ai/confidence.js';
import { logger } from '../logger.js';
import { notifyFetch, sendFailureMessage } from '../net/egress.js';
import { conditionLabel, formatPriceWithCondition, memberPrice } from './condition-label.js';
import { formatMoney } from '../lib/currency.js';
import { reasonHeading, reasonLabel } from './alert-reason.js';
import { HELD_READ_DISCORD_PREFIX, HELD_READ_LABEL, HELD_READ_LINE } from './held-read.js';

function discordTitlePrefix(level: Confidence['level']): string {
  if (level === 'HIGH') return '🟢 STRONG BUY — ';
  if (level === 'MEDIUM') return '🟡 GOOD DEAL — ';
  return '';
}

/**
 * Pure HTTP sender for Discord. Threshold checks and cooldown are handled
 * upstream in cron.ts so all notification channels share the same logic.
 *
 * `condition` (when non-'new') tags the Current Price field so a user sees
 * "$239.00 (Warehouse)" instead of just "$239.00" — disambiguates a
 * winning warehouse / refurb / open-box listing from a fresh-new one.
 */
export async function sendDiscordPriceAlert(
  tracker: Tracker,
  currentPrice: number,
  webhookUrl: string,
  aiCommentary?: string | null,
  confidence?: Confidence | null,
  condition?: TrackerUrlCondition | null,
  low?: { tier: string; context: string } | null,
  // The price's store's currency (lib/currency.ts); every amount here is in it.
  currency: string = 'USD',
  // A held read (notifications/held-read.ts): marked "check the page", no deal badge.
  held: boolean = false,
): Promise<boolean> {
  // Record-low alerts (phase 1) fire without a threshold; all others need one.
  if (!tracker.threshold_price && !low) return false;

  const titlePrefix = held ? HELD_READ_DISCORD_PREFIX : confidence ? discordTitlePrefix(confidence.level) : '';

  const fields: Record<string, unknown>[] = [];
  if (held) fields.push({ name: HELD_READ_LABEL, value: HELD_READ_LINE, inline: false });
  fields.push(
    { name: 'Current Price', value: formatPriceWithCondition(currentPrice, condition, currency), inline: true },
  );
  if (tracker.threshold_price) {
    fields.push(
      { name: 'Target', value: formatMoney(tracker.threshold_price, currency), inline: true },
      // A record low can be above the target.
      ...(currentPrice <= tracker.threshold_price
        ? [{ name: 'Savings', value: formatMoney(tracker.threshold_price - currentPrice, currency), inline: true }]
        : []),
    );
  }
  if (low) {
    fields.push({
      name: reasonLabel(low.tier),
      value: low.context,
      inline: false,
    });
  }

  const embed: Record<string, unknown> = {
    title: low && !tracker.threshold_price
      ? `${titlePrefix}${reasonHeading(low.tier)}: ${tracker.name}`
      : `${titlePrefix}Price Drop Alert: ${tracker.name}`,
    color: 0x00c853,
    fields,
    url: tracker.url,
    timestamp: new Date().toISOString(),
    footer: { text: 'Price Tracker' },
  };

  // Build description: aiCommentary (when present) above reasons line.
  const descriptionParts: string[] = [];
  if (aiCommentary) descriptionParts.push(aiCommentary);
  if (confidence && confidence.reasons.length > 0) {
    descriptionParts.push(confidence.reasons.join(' · '));
  }
  if (descriptionParts.length > 0) {
    embed.description = descriptionParts.join('\n');
  }

  try {
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });

    if (!response.ok) {
      logger.error({ ...(await failureFields(response)), trackerId: tracker.id }, 'Discord webhook failed');
      return false;
    }

    logger.info({ trackerId: tracker.id, price: currentPrice }, 'Discord price alert sent');
    return true;
  } catch (err) {
    logger.error({ err, trackerId: tracker.id }, 'Discord webhook request failed');
    return false;
  }
}

/** Digest delivery (phase 3): one embed; description capped to Discord's 4096 limit. */
export async function sendDiscordDigest(
  title: string,
  description: string,
  webhookUrl: string,
): Promise<boolean> {
  const embed = {
    title,
    description: description.length > 4000 ? description.slice(0, 4000) + '\u2026' : description,
    color: 0x2563eb,
    timestamp: new Date().toISOString(),
    footer: { text: 'Price Tracker' },
  };
  try {
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });
    if (!response.ok) {
      logger.error(await failureFields(response), 'Discord digest failed');
      return false;
    }
    logger.info('Discord digest sent');
    return true;
  } catch (err) {
    logger.error({ err }, 'Discord digest request failed');
    return false;
  }
}

export async function sendDiscordErrorAlert(
  tracker: Tracker,
  error: string,
  webhookUrl: string,
  itemUrl: string,
): Promise<boolean> {
  const embed = {
    title: `Can't check the price: ${tracker.name}`,
    color: 0xff1744,
    description: error.slice(0, 1024),
    fields: [
      { name: 'In Price Tracker', value: itemUrl },
      { name: "The store's page", value: tracker.url },
    ],
    timestamp: new Date().toISOString(),
    footer: { text: 'Price Tracker' },
  };

  try {
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });
    return response.ok;
  } catch (err) {
    logger.error({ err, trackerId: tracker.id }, 'Discord error alert failed');
    return false;
  }
}

import type { Project, BasketState, BasketMember } from '../projects/types.js';

export async function sendDiscordBasketAlert(
  project: Project,
  basket: BasketState,
  members: BasketMember[],
  webhookUrl: string,
  aiCommentary?: string | null,
): Promise<boolean> {
  if (basket.total === null) return false;
  // Every amount in the basket's currency (one per basket; projects/basket.ts).
  const c = basket.currency ?? 'USD';
  const memberLines = members
    .map(m => `• ${m.tracker_name} — ${memberPrice(m, c)}`)
    .join('\n');
  const baseDescription = `${memberLines}`;
  const description = aiCommentary
    ? `${baseDescription}\n\n${aiCommentary}`
    : baseDescription;

  const embed: Record<string, unknown> = {
    title: `Project ready: ${project.name}`,
    color: 0x00c853,
    description,
    fields: [
      { name: 'Total', value: formatMoney(basket.total, c), inline: true },
      { name: 'Target', value: formatMoney(project.target_total, c), inline: true },
      { name: 'Savings', value: formatMoney(project.target_total - basket.total, c), inline: true },
      { name: 'Items', value: String(basket.item_count), inline: true },
    ],
  };

  try {
    const resp = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });
    return resp.ok;
  } catch (err) {
    logger.error({ err, projectId: project.id }, 'Discord basket alert failed');
    return false;
  }
}

export async function sendDiscordPurchaseArm(
  trackerName: string,
  currentPrice: number,
  threshold: number,
  buyUrl: string,
  webhookUrl: string,
  trackerId: number,
): Promise<boolean> {
  const embed = {
    title: `🛒 Ready to buy: ${trackerName}`,
    color: 0xff9900,
    description: `Hit **${formatMoney(currentPrice)}** (your target ${formatMoney(threshold)}).`,
    fields: [{ name: 'Next', value: `[Buy it yourself on Amazon →](${buyUrl})` }],
  };
  try {
    const resp = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });
    if (!resp.ok) {
      logger.error({ ...(await failureFields(resp)), trackerId }, 'Discord purchase-arm failed');
      return false;
    }
    return true;
  } catch (err) {
    logger.error({ err, trackerId }, 'Discord purchase-arm request failed');
    return false;
  }
}

/**
 * What a failed send logs: the status, the reply's length, and Discord's own
 * error code (`{"code": 50035, ...}`; an integer it defines, e.g. "invalid
 * form body"), never the reply's text: its `message` and `errors` can echo
 * the payload (a tracker name, a buy link). A reply that isn't Discord's
 * JSON (a proxy's page) logs no code. Never throws.
 */
async function failureFields(response: Response): Promise<{ status: number; replyLength: number; discordCode?: number }> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    return { status: response.status, replyLength: 0 };
  }
  let code: unknown;
  try {
    code = (JSON.parse(text) as { code?: unknown } | null)?.code;
  } catch {
    code = undefined;
  }
  return {
    status: response.status,
    replyLength: text.length,
    ...(Number.isSafeInteger(code) ? { discordCode: code as number } : {}),
  };
}

export async function testDiscordWebhook(webhookUrl: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const response = await notifyFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [{
          title: 'Price Tracker - Test Notification',
          description: 'Webhook is working correctly!',
          color: 0x2196f3,
          timestamp: new Date().toISOString(),
        }],
      }),
    });
    if (!response.ok) {
      const body = await response.text();
      return { ok: false, error: `Discord returned ${response.status}: ${body.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: sendFailureMessage(err, 'discord') };
  }
}
