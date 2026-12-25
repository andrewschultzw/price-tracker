import { sendDiscordPurchaseArm } from './discord.js';
import { sendNtfyPurchaseArm } from './ntfy.js';
import { sendWebPushPurchaseArm } from './web-push.js';
import { sendEmailPurchaseArm } from './email.js';
import { sendGenericPurchaseArm } from './webhook.js';
import type { EnabledChannels } from '../scheduler/cron.js';
import { logger } from '../logger.js';
import { policyForUser, withEgressPolicy } from '../net/egress.js';

export function purchaseArmContent(
  trackerName: string,
  currentPrice: number,
  threshold: number,
  buyUrl: string,
): { title: string; body: string } {
  return {
    title: `🛒 Ready to buy: ${trackerName}`,
    body: `${trackerName} hit $${currentPrice.toFixed(2)} (your target $${threshold.toFixed(2)}). Buy it yourself on Amazon: ${buyUrl}`,
  };
}

export async function firePurchaseArm(
  trackerName: string,
  currentPrice: number,
  threshold: number,
  buyUrl: string,
  channels: EnabledChannels,
  userId: number,
  trackerId: number,
): Promise<string[]> {
  const { title, body } = purchaseArmContent(trackerName, currentPrice, threshold, buyUrl);
  const tasks: { name: string; p: Promise<boolean> }[] = [];

  // The owner's alerts go only where the owner may send (net/egress.ts).
  withEgressPolicy(policyForUser(userId), () => {
    if (channels.discord) {
      tasks.push({ name: 'discord', p: sendDiscordPurchaseArm(trackerName, currentPrice, threshold, buyUrl, channels.discord, trackerId) });
    }
    if (channels.ntfy) {
      tasks.push({ name: 'ntfy', p: sendNtfyPurchaseArm(trackerName, currentPrice, threshold, buyUrl, channels.ntfy, channels.ntfyToken, trackerId) });
    }
    if (channels.web_push) {
      tasks.push({ name: 'web_push', p: sendWebPushPurchaseArm(trackerName, currentPrice, threshold, buyUrl, userId) });
    }
    if (channels.email) {
      tasks.push({ name: 'email', p: sendEmailPurchaseArm(trackerName, currentPrice, buyUrl, channels.email, title, body, trackerId) });
    }
    if (channels.webhook) {
      tasks.push({ name: 'webhook', p: sendGenericPurchaseArm(trackerName, currentPrice, threshold, buyUrl, channels.webhook, body, trackerId) });
    }
  });

  const results = await Promise.all(tasks.map(t => t.p));
  const sent = tasks.filter((_, i) => results[i]).map(t => t.name);
  // The tracker's name is the user's own label: logs carry the id only.
  logger.info({ trackerId, userId, sent }, 'purchase_arm_dispatched');
  return sent;
}
