import type { ScheduledTask } from 'node-cron';
import { scheduleJob } from '../lib/scheduled-job.js';
import PQueue from 'p-queue';
import { normalizeTrackerUrl, isShortLinkUrl } from '../lib/normalize-url.js';
import {
  getDueTrackerUrls,
  getTrackerUrlById,
  ownerCheckHold,
  getTrackerById,
  updateTrackerUrl,
  updateTrackerNormalizedUrl,
  refreshTrackerAggregates,
  addPriceRecord,
  getSetting,
  getLastNotificationForSellerChannel,
  addNotification,
  getRecentSuccessfulPricesForSeller,
  getSellersWithPendingConfirmation,
  getActiveProjectIdsForTracker,
  getActiveWebPushSubscriptionsForUser,
  getDailyMinHistoryForTracker,
  hasDeterministicPriceForSeller,
  lastReadBeforeConditions,
  storeCurrency,
} from '../db/queries.js';
import { AI_FALLBACK_SOURCE } from '../scraper/ai-fallback.js';
import {
  computePriceStats,
  evaluateLowTier,
  formatLowContext,
  type LowTier,
} from '../stats/price-stats.js';
import type { Tracker, TrackerUrl } from '../db/queries.js';
import { newsUnderRules, storeSoldOut, tellingRules } from '../db/alert-rules.js';
import type { NewReason } from '../alerts/rules.js';
import { combineReasons, isNewerRule } from '../notifications/alert-reason.js';
import { keepProjectsQuiet } from '../db/condition-changes.js';
import { FAILED_BY_HAND_NOTE, storeCounts } from '../db/counting.js';
import { extractPrice } from '../scraper/extractor.js';
import { noteLoad } from '../scraper/store-gap.js';
import { adoptScrapedTitle } from '../db/tracker-title.js';
import { foreignTarget, hasSentLink, setFirstTarget } from '../db/app-adds.js';
import { getDb } from '../db/connection.js';
import { isPrivateItem } from '../db/private-items.js';
import { isStoresPage } from '../db/pictures.js';
import { offerPicture } from '../pictures/queue.js';
import type { ScrapeOutcome } from '../scraper/extractor.js';
import { ScrapeError } from '../scraper/retry.js';
import { browserBoxTick, routesToBrowserBox, requestBoxCheck } from './browser-box.js';
import { sourceToRecord } from './page-wide-hold.js';
import { usesShopifyPool } from '../scraper/shopify.js';
import {
  shopifyBackoffUntil,
  shopifyPoolSettings,
  ShopifyThrottledError,
} from '../scraper/shopify-pool.js';
import { classifyFailure, storedFailureKind, storedFailureMessage, problemAlertText, type FailureKind } from '../scraper/failure-kind.js';
import { RETAILER_BLOCKED_ERROR_MESSAGE } from '../scraper/blocked-retailers.js';
import {
  isPlausibilityGuardSuspicious,
  computePlausibilityBaseline,
} from '../scraper/plausibility-guard.js';
import { sendDiscordPriceAlert, sendDiscordErrorAlert } from '../notifications/discord.js';
import { sendNtfyPriceAlert, sendNtfyErrorAlert } from '../notifications/ntfy.js';
import { sendGenericPriceAlert, sendGenericErrorAlert } from '../notifications/webhook.js';
import { alertEmailFor } from '../notifications/alert-address.js';
import { sendEmailErrorAlert } from '../notifications/email.js';
import { enqueueEmailAlert, flushEmailOutbox, recoverEmailOutbox } from '../notifications/email-outbox.js';
import { sendWebPushPriceAlert } from '../notifications/web-push.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { amazonStorefront, extractAmazonAsin } from '../lib/affiliate.js';
import { getOpenIntentForTracker, getMostRecentTerminalIntent, createIntent } from '../db/purchase-intents.js';
import { firePurchaseArm } from '../notifications/purchase-arm.js';
import { generateAlertCopy, computeSignalsAndVerdictForTracker } from '../ai/generators.js';
import { computeConfidence } from '../ai/confidence.js';
import type { Confidence } from '../ai/confidence.js';
import { evaluateAndFireForProject } from '../projects/firer.js';
import { EgressBlockedError, policyForItem, policyForUser, REQUEST_DEADLINE_MS, withEgressPolicy } from '../net/egress.js';
import { currencyFor, formatMoney } from '../lib/currency.js';

const PUBLIC_ORIGIN = 'https://prices.schultzsolutions.tech';

const queue = new PQueue({ concurrency: config.maxConcurrentScrapes });
let task: ScheduledTask | null = null;

/** Seller fields every successful check (priced or out of stock) resets. */
const HEALTHY_SELLER_RESET = {
  last_error: null,
  consecutive_failures: 0,
  status: 'active',
  dormant_step: 0,
  next_retry_at: null,
  failure_kind: null,
} as const;

function sqlTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

export interface DormantBackoff {
  /** 1-based index into config.dormantBackoffDays. */
  step: number;
  nextRetryAt: string;
  /** True on the transition into dormant (the one time we alert). */
  entered: boolean;
}

/**
 * Where a failed check leaves the seller's dormant backoff, or null to stay
 * on the normal schedule.
 * Scheduled checks only: a failed check by hand never gets here.
 *   - Already dormant: one step on (1d → 3d → 7d, then 7d for good).
 *   - Not dormant: enter at step 1 when the listing is gone (no point in
 *     fast retries) or the failure limit is reached.
 */
export function nextDormantState(
  seller: Pick<TrackerUrl, 'status' | 'dormant_step'>,
  failureKind: FailureKind,
  failures: number,
  nowMs: number = Date.now(),
): DormantBackoff | null {
  const days = config.dormantBackoffDays;
  const at = (step: number): string => sqlTimestamp(nowMs + days[step - 1] * 86_400_000);
  if (seller.status === 'dormant') {
    const step = Math.min(Math.max(seller.dormant_step, 1) + 1, days.length);
    return { step, nextRetryAt: at(step), entered: false };
  }
  // Deterministic: retrying soon won't help a gone listing or an address
  // this user may not reach.
  if (failureKind === 'listing_gone' || failureKind === 'not_allowed' || failures >= config.maxConsecutiveFailures) {
    return { step: 1, nextRetryAt: at(1), entered: true };
  }
  return null;
}

const PLAUSIBILITY_GUARD_MEDIAN_WINDOW = 10;
const PLAUSIBILITY_CONFIRM_DELAY_BASE_MS = 90_000;
const PLAUSIBILITY_CONFIRM_DELAY_JITTER_MS = 90_000;
const PLAUSIBILITY_RESTART_STALE_AGE_MS = 600_000;

export type ChannelName = 'discord' | 'ntfy' | 'webhook' | 'email' | 'web_push';

export const CHANNEL_NAMES: readonly ChannelName[] = ['discord', 'ntfy', 'webhook', 'email', 'web_push'] as const;

export interface EnabledChannels {
  discord?: string;
  ntfy?: string;
  // Optional Bearer token for self-hosted ntfy instances with
  // deny-all auth. Only meaningful when ntfy is also set.
  ntfyToken?: string;
  webhook?: string;
  email?: string;
  web_push?: boolean;       // true when user has any active subscription
}

/**
 * Resolve a channel's cooldown duration for a given user, falling back
 * to `config.notificationCooldownHours` (72h) when unset, blank, non-
 * numeric, or negative. Zero is a valid value and means "no cooldown".
 */
export function getCooldownHoursForChannel(userId: number, channel: ChannelName): number {
  const raw = getSetting(`${channel}_cooldown_hours`, userId);
  if (raw === undefined || raw === '') return config.notificationCooldownHours;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return config.notificationCooldownHours;
  return parsed;
}

const MIN_CONF_RANK = { LOW: 0, MEDIUM: 1, HIGH: 2 } as const;

export function getChannelMinConfidenceRank(userId: number, channel: ChannelName): number {
  const raw = getSetting(`${channel}_min_confidence`, userId);
  if (raw === 'MEDIUM') return MIN_CONF_RANK.MEDIUM;
  if (raw === 'HIGH') return MIN_CONF_RANK.HIGH;
  return MIN_CONF_RANK.LOW;
}

/** The channels alerts go to that leave out the weaker ones, by the owner's own setting. */
export function getStrengthLimits(userId: number): { channel: ChannelName; level: 'MEDIUM' | 'HIGH' }[] {
  const channels = getEnabledChannels(userId);
  return CHANNEL_NAMES.flatMap(channel => {
    const rank = channels[channel] ? getChannelMinConfidenceRank(userId, channel) : MIN_CONF_RANK.LOW;
    return rank === MIN_CONF_RANK.LOW ? [] : [{ channel, level: rank === MIN_CONF_RANK.HIGH ? 'HIGH' as const : 'MEDIUM' as const }];
  });
}

export function getEnabledChannels(userId: number | null | undefined): EnabledChannels {
  if (!userId) return {};
  const result: EnabledChannels = {
    discord: getSetting('discord_webhook_url', userId) || undefined,
    ntfy: getSetting('ntfy_url', userId) || undefined,
    ntfyToken: getSetting('ntfy_token', userId) || undefined,
    webhook: getSetting('generic_webhook_url', userId) || undefined,
    email: alertEmailFor(userId),
  };
  const subs = getActiveWebPushSubscriptionsForUser(userId);
  if (subs.length > 0) result.web_push = true;
  return result;
}

function hasAnyChannel(channels: EnabledChannels): boolean {
  return !!(channels.discord || channels.ntfy || channels.webhook || channels.email || channels.web_push);
}

/**
 * Build a "synthetic tracker" that carries the seller's URL and price so
 * notification channels (which still take a Tracker for back-compat) see
 * the right URL in the message body. The name is appended with the seller
 * hostname so alerts say "Husq Chainsaw Case @ amazon.com".
 */
function buildAlertTracker(tracker: Tracker, seller: TrackerUrl, currentPrice: number | null): Tracker {
  let host = '';
  try { host = new URL(seller.url).hostname.replace(/^www\./, ''); } catch { host = ''; }
  return {
    ...tracker,
    url: seller.url,
    name: host ? `${tracker.name} @ ${host}` : tracker.name,
    last_price: currentPrice ?? tracker.last_price,
    last_error: seller.last_error,
    consecutive_failures: seller.consecutive_failures,
  };
}

/**
 * What is left of a store's quiet mark (tracker_urls.quiet_price, the price
 * its owner had already seen) after a read. Null: from this read on it alerts
 * like any other.
 */
export function quietAfter(quiet: number, price: number, now: {
  target: number | null;
  /** Sold out before this read: "back in stock" announces the price itself. */
  restocked: boolean;
  /** Its earlier prices, newest first. */
  priorPrices: number[];
  /** The last read is being held as a possible misread. */
  confirming: boolean;
}): number | null {
  const dropFraction = config.plausibilityGuardDropThreshold;
  if (price <= 0) return quiet; // nothing was read
  if (now.restocked || !now.target || price > now.target) return null;
  // The mark was a misread itself ($0, or far below this price): this is the
  // first price its owner really sees.
  if (quiet <= 0 || isPlausibilityGuardSuspicious(quiet, [price], dropFraction)) return price;
  if (price >= quiet) return quiet;
  // Lower is news, but a misread isn't: that one must not use up the mark.
  return isPlausibilityGuardSuspicious(price, now.priorPrices, dropFraction) && !now.confirming ? quiet : null;
}

/**
 * Buy-on-trigger arm decision. Runs AFTER the plausibility guard (every
 * firePriceAlerts call site is post-guard), so a $0/implausible misread
 * never arms a purchase. Returns true when it armed (caller suppresses the
 * normal price alert); false to fall through to normal alerting.
 */
export async function maybeArmPurchase(
  trackerId: number,
  currentPrice: number,
  seller: TrackerUrl,
  channels: EnabledChannels,
): Promise<boolean> {
  const tracker = getTrackerById(trackerId);
  if (!tracker || tracker.buy_armed !== 1 || !tracker.threshold_price) return false;
  // Bought while this check was reading the page: no link to buy it again.
  if (tracker.status === 'purchased') return false;
  // Alerts can now fire without a threshold hit (record lows, phase 1) —
  // never arm a purchase at a price the user's threshold doesn't cover.
  if (currentPrice > tracker.threshold_price) return false;
  // Only ever a new store's price, even when every condition counts: the buy
  // link opens the ordinary listing, not the refurbished or warehouse offer.
  if (seller.condition !== 'new') return false;
  // amazon.com only: a regional store's price is pounds, euros or another
  // currency, not the dollars of the buy limit, and the buy link (lib/buy-arm.ts)
  // is amazon.com's. Such a seller gets the ordinary price alert.
  if (amazonStorefront(seller.url) !== 'amazon.com') return false;

  const asin =
    extractAmazonAsin(seller.url) ??
    (tracker.normalized_url ? extractAmazonAsin(tracker.normalized_url) : null);
  if (!asin) return false;

  if (getOpenIntentForTracker(trackerId)) return false; // one-open-intent invariant

  // Re-arm cooldown: don't immediately re-arm after expired/not_completed.
  const recent = getMostRecentTerminalIntent(trackerId);
  if (recent) {
    const ref = recent.resolved_at ?? recent.expires_at;
    const elapsedMs = Date.now() - new Date(ref.replace(' ', 'T') + 'Z').getTime();
    if (elapsedMs < config.reArmCooldownHours * 3600 * 1000) return false;
  }

  const expires_at = new Date(Date.now() + config.armExpiryHours * 3600 * 1000)
    .toISOString().replace('T', ' ').slice(0, 19);
  // Intent is created before the notification so the token is available in
  // buyUrl. If firePurchaseArm throws (e.g. all channels error), the intent
  // is left 'armed' and the expiry sweep retires it; the next cron tick's
  // open-intent guard prevents double-arming, and after expiry the tracker
  // falls through to a normal price alert. Intentional — no compensation needed.
  const intent = createIntent({
    tracker_id: trackerId,
    tracker_url_id: seller.id,
    asin,
    price_at_arm: currentPrice,
    threshold_at_arm: tracker.threshold_price,
    quantity: tracker.buy_quantity ?? 1,
    expires_at,
  });

  const buyUrl = `${PUBLIC_ORIGIN}/buy/${intent.token}`;
  await firePurchaseArm(tracker.name, currentPrice, tracker.threshold_price, buyUrl, channels, tracker.user_id!, tracker.id);
  logger.info({ tracker_id: trackerId, intent_id: intent.id, asin }, 'purchase_armed');
  return true;
}

/** How checkTrackerUrl runs, beyond where its outcome comes from. */
export interface CheckOptions {
  /**
   * End the check once the reading is written, and send its alerts after
   * (a request that must not wait on a slow receiver: creating a tracker,
   * adding a seller). A failed send is logged, not a failed check.
   */
  alertsInBackground?: boolean;
  /**
   * Asked for by hand, but a failure counts like a scheduled check's: the
   * check that comes with adding a store (its first regular one), and one
   * the patient browser had already started when someone asked.
   */
  counts?: boolean;
}

/** How a check went: the page was read (sold out counts), it failed, or a store's limit put it off. */
export type CheckOutcome = 'read' | 'failed' | 'put_off';

/** Alert sends still running after their check ended (alertsInBackground). */
const backgroundAlerts = new Set<Promise<void>>();

/** How long an alert waits for its AI-written line before going without. */
const ALERT_COPY_WAIT_MS = 3_000;

/**
 * How long shutdown waits for alerts sent in the background: the AI line's
 * wait, then the sends, which run side by side and each go through
 * egressFetch (no request outlives REQUEST_DEADLINE_MS), plus a margin for
 * the DB reads and writes around them. A sender without that deadline is
 * cut at shutdown: today, a purchase arm's email, sent over SMTP with
 * nodemailer's own timeouts (tasks/todo.md).
 */
export const BACKGROUND_ALERTS_WAIT_MS = ALERT_COPY_WAIT_MS + REQUEST_DEADLINE_MS + 2_000;

/**
 * Wait (bounded) until every alert sent in the background has ended, so
 * shutdown doesn't cut a send or close the DB before its cooldown row is
 * written (the next check would then send it again).
 */
export async function waitForBackgroundAlerts(timeoutMs: number = BACKGROUND_ALERTS_WAIT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const drained = (async () => {
    while (backgroundAlerts.size > 0) await Promise.all([...backgroundAlerts]);
  })();
  await Promise.race([drained, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  clearTimeout(timer);
}

/** Record-low or restock context threaded from checkTrackerUrl into the channel senders. */
export interface LowAlert {
  tier: LowTier | 'back_in_stock';
  /** Human line, e.g. "Lowest price ever seen (prev. $429.00 · 289 days tracked)". */
  context: string;
}

/** What is news under the newer rules (alerts/rules.ts), and whether nothing else is: no target, record low or restock. */
interface NewerRules {
  news: NewReason[];
  only: boolean;
}

/**
 * Fire price alerts for every enabled channel that isn't currently in
 * cooldown for this (tracker, seller, channel). Cooldown duration is
 * resolved per-channel from user settings, falling back to
 * config.notificationCooldownHours when unset. `bypassCooldown=true`
 * skips the gate entirely (manual "Check Now" path). The owner's alerts go
 * only where the owner may send (net/egress.ts).
 */
function firePriceAlerts(
  alertTracker: Tracker,
  currentPrice: number,
  channels: EnabledChannels,
  seller: TrackerUrl,
  bypassCooldown: boolean,
  low: LowAlert | null,
  // A held read (page-wide-hold.ts): its owner is alerted, marked "check the
  // page" and without a deal badge (notifications/held-read.ts), but it never
  // arms a purchase. Required, so a new call site can't forget it.
  held: boolean,
  // The price's store's currency (lib/currency.ts): every channel's amounts.
  currency: string,
  newer: NewerRules,
): Promise<string[]> {
  return withEgressPolicy(policyForUser(alertTracker.user_id), () =>
    firePriceAlertsForOwner(alertTracker, currentPrice, channels, seller, bypassCooldown, low, held, currency, newer));
}

async function firePriceAlertsForOwner(
  alertTracker: Tracker,
  currentPrice: number,
  channels: EnabledChannels,
  seller: TrackerUrl,
  bypassCooldown: boolean,
  low: LowAlert | null,
  held: boolean,
  currency: string,
  newer: NewerRules,
): Promise<string[]> {
  // Buy-on-trigger: an eligible armed tracker arms a purchase instead of a
  // price alert. Returning [] means the caller's addNotification loop records
  // nothing — the purchase_intents row is this event's record. Not on a held
  // read: it may be another product's price on a page that no longer shows
  // this one, and an arm would use up the one open intent and its cooldown.
  // Cheap gate first: skip the arm-decision DB read entirely for the common
  // unarmed case. maybeArmPurchase re-fetches the tracker for the fields it
  // needs only when we actually might arm.
  if (alertTracker.buy_armed === 1 && !held &&
      await maybeArmPurchase(alertTracker.id, currentPrice, seller, channels)) {
    return [];
  }

  const userId = alertTracker.user_id!;
  const tasks: { name: ChannelName; promise: Promise<boolean> }[] = [];

  // Confidence is independent of the AI flag — it's a pure deterministic
  // categorization on top of the existing computeSignals output. Compute
  // signals once, reuse for both the (optional) AI alert-copy prompt and
  // the per-channel confidence rendering.
  let confidence: Confidence | null = null;
  // What a person reads: the badge and "all-time low" line only at a good
  // price (ai/verdict.ts). `confidence` itself still decides which channels
  // send and is the webhook's field, both unchanged (tasks/todo.md has the
  // open choice of fixing the score too).
  let shownConfidence: Confidence | null = null;
  let aiCommentary: string | null = null;

  try {
    const sv = await computeSignalsAndVerdictForTracker(alertTracker.id, { price: currentPrice, currency });
    if (sv) {
      confidence = computeConfidence(sv.signals);
      shownConfidence = sv.verdict?.tier === 'BUY' ? confidence : null;

      if (process.env.AI_ENABLED === 'true') {
        const oldPrice = seller.last_price ?? currentPrice;
        aiCommentary = await Promise.race([
          generateAlertCopy({
            trackerId: alertTracker.id,
            trackerName: alertTracker.name,
            oldPrice,
            newPrice: currentPrice,
            signals: sv.signals,
            verdict: sv.verdict,
            confidence: shownConfidence,
            currency,
          }),
          new Promise<null>(resolve => setTimeout(() => resolve(null), ALERT_COPY_WAIT_MS)),
        ]);
      }
    }
  } catch {
    confidence = null;
    shownConfidence = null;
    aiCommentary = null;
  }

  // Deleted while the lines above were written: nobody is told of it any more.
  if (wasDeleted(seller)) return [];

  // One line for every reason. If a newer rule leads, a target that isn't
  // reached stays out of what a person reads (the webhook still names it).
  const why = combineReasons(low, newer.news);
  const target = alertTracker.threshold_price;
  const shownTracker = { ...alertTracker };
  if (why && isNewerRule(why.tier) && target && currentPrice > target) shownTracker.threshold_price = null;
  // Their reasons name the price they go by. The one before this check can be
  // another, and a message shows only one of the two.
  if (newer.news.length > 0) shownTracker.last_price = null;

  // The "winning URL" for the alert is `seller` itself — checkTrackerUrl
  // operates per-seller, so each invocation of firePriceAlerts already has
  // the per-seller row whose price is being announced. Pass its condition
  // through to every channel so non-'new' listings get tagged inline.
  const sellerCondition = seller.condition;

  // Compute alert rank from confidence level (null confidence = LOW)
  const alertRank = confidence ? MIN_CONF_RANK[confidence.level] : MIN_CONF_RANK.LOW;

  // Build per-channel minimum confidence ranks
  const channelMinRanks = Object.fromEntries(
    CHANNEL_NAMES.map(ch => [ch, getChannelMinConfidenceRank(userId, ch)])
  ) as Record<ChannelName, number>;

  // Filter to only channels that meet the confidence threshold
  const allowedChannels = CHANNEL_NAMES.filter(
    ch => channels[ch] && alertRank >= channelMinRanks[ch]
  );

  // If all channels are suppressed by confidence, log and return early
  if (allowedChannels.length === 0) {
    logger.info(
      {
        tracker_id: alertTracker.id,
        user_id: userId,
        confidence_level: confidence?.level ?? 'LOW',
      },
      'alert_suppressed_by_min_confidence'
    );
    return [];
  }

  for (const name of allowedChannels) {
    if (!bypassCooldown) {
      const cooldownHours = getCooldownHoursForChannel(userId, name);
      if (cooldownHours > 0) {
        const last = getLastNotificationForSellerChannel(alertTracker.id, seller.id, name, !newer.only);
        if (last) {
          const cooldownMs = cooldownHours * 60 * 60 * 1000;
          const elapsed = Date.now() - new Date(last.sent_at + 'Z').getTime();
          if (elapsed < cooldownMs) {
            const minutesUntilReady = Math.ceil((cooldownMs - elapsed) / 60000);
            logger.info(
              {
                trackerId: alertTracker.id,
                trackerUrlId: seller.id,
                channel: name,
                cooldownHours,
                lastSentAt: last.sent_at,
                minutesUntilReady,
              },
              `Cooldown active for ${name} — alert suppressed for ${minutesUntilReady} more minute(s)`,
            );
            continue;
          }
        }
      }
    }

    let promise: Promise<boolean>;
    switch (name) {
      case 'discord':
        promise = sendDiscordPriceAlert(shownTracker, currentPrice, channels.discord!, aiCommentary, shownConfidence, sellerCondition, why, currency, held);
        break;
      case 'ntfy':
        promise = sendNtfyPriceAlert(shownTracker, currentPrice, channels.ntfy!, channels.ntfyToken, aiCommentary, shownConfidence, sellerCondition, why, currency, held);
        break;
      case 'webhook':
        promise = sendGenericPriceAlert(alertTracker, currentPrice, channels.webhook!, aiCommentary, confidence, sellerCondition, low, currency, held, newer.news);
        break;
      case 'email':
        // Queued, not sent: the outbox batches a user's alerts that land
        // within a few minutes of each other into one email. Queued counts
        // as sent, so the notifications row (and the cooldown) is recorded now.
        promise = Promise.resolve(enqueueEmailAlert({
          userId,
          trackerId: alertTracker.id,
          trackerUrlId: seller.id,
          name: alertTracker.name,
          url: alertTracker.url,
          price: currentPrice,
          oldPrice: newer.news.length > 0 ? null : seller.last_price ?? null,
          thresholdPrice: shownTracker.threshold_price ?? null,
          aiCommentary,
          confidence: shownConfidence,
          condition: sellerCondition ?? null,
          low: why,
          currency,
          held,
        }));
        break;
      case 'web_push':
        promise = sendWebPushPriceAlert(shownTracker, currentPrice, userId, aiCommentary, shownConfidence, sellerCondition, why, currency, held);
        break;
    }
    tasks.push({ name, promise });
  }

  const results = await Promise.all(tasks.map(t => t.promise));
  return tasks.filter((_, i) => results[i]).map(t => t.name);
}

async function fireErrorAlerts(
  alertTracker: Tracker,
  error: string,
  channels: EnabledChannels,
): Promise<void> {
  // Where the owner can do something about it; the store's page is often the dead one.
  const itemUrl = `${PUBLIC_ORIGIN}/tracker/${alertTracker.id}`;
  await withEgressPolicy(policyForUser(alertTracker.user_id), () => {
    const senders: Promise<boolean>[] = [];
    if (channels.discord) senders.push(sendDiscordErrorAlert(alertTracker, error, channels.discord, itemUrl));
    if (channels.ntfy) senders.push(sendNtfyErrorAlert(alertTracker, error, channels.ntfy, itemUrl, channels.ntfyToken));
    if (channels.webhook) senders.push(sendGenericErrorAlert(alertTracker, error, channels.webhook));
    if (channels.email) senders.push(sendEmailErrorAlert(alertTracker, error, channels.email, itemUrl));
    return Promise.all(senders);
  });
}

/** Whether the price just recorded waits to be confirmed, or is so far below those before it that it could be a misread. */
function inDoubt(trackerUrlId: number, price: number): boolean {
  if (getTrackerUrlById(trackerUrlId)?.pending_confirmation_at) return true;
  const before = getRecentSuccessfulPricesForSeller(trackerUrlId, PLAUSIBILITY_GUARD_MEDIAN_WINDOW).slice(1);
  return isPlausibilityGuardSuspicious(price, before, config.plausibilityGuardDropThreshold);
}

/**
 * Offer the picture a store's page names, if that page is the store's own
 * product and the price it was read with, if any, isn't in doubt. Never fails a check.
 */
function takePicture(seller: TrackerUrl, address: string, pageKey: string | null, price?: number): void {
  try {
    if (price !== undefined && inDoubt(seller.id, price)) return;
    if (pageKey && isStoresPage(seller, pageKey)) offerPicture(seller, address);
  } catch (err) {
    logger.error({ trackerId: seller.tracker_id, trackerUrlId: seller.id, err }, "Could not take the page's picture");
  }
}

/** The item, or this store of it, was deleted while something was waited for: nothing is left to record or to tell. */
function wasDeleted(seller: TrackerUrl): boolean {
  if (getTrackerUrlById(seller.id)) return false;
  logger.info({ trackerId: seller.tracker_id, trackerUrlId: seller.id }, 'Seller was deleted during its check; nothing recorded');
  return true;
}

/**
 * Scrape a single seller (tracker_urls row). This replaces the old
 * per-tracker checkTracker(). After updating the seller's own state, we
 * re-aggregate the parent tracker's denormalized fields so the dashboard
 * keeps showing the lowest-across-sellers price.
 *
 * `manual` is true for a check someone asked for ("Check Now", adding a
 * store). Two things differ from a scheduled one:
 *   - Its price alerts skip the cooldown: silently suppressing one because
 *     of an arbitrary 6-hour timer would be surprising.
 *   - If it fails, it doesn't count (except opts.counts): the store's
 *     failures, wait and next check stay as they were, and no problem alert
 *     is sent. If it works, it clears the problem like any other.
 *
 * Returns how it went, or undefined when nothing was checked.
 */
export async function checkTrackerUrl(
  trackerUrlId: number,
  manual: boolean = false,
  // Where the outcome comes from. Default: the server loads the page
  // (extractPrice). The patient browser passes the page it loaded instead
  // (scheduler/browser-box.ts), and everything after the fetch is shared.
  getOutcome?: (seller: TrackerUrl, tracker: Tracker) => Promise<ScrapeOutcome>,
  opts: CheckOptions = {},
): Promise<CheckOutcome | undefined> {
  try {
    const seller = getTrackerUrlById(trackerUrlId);
    if (!seller) return;
    const found = getTrackerById(seller.tracker_id);
    if (!found) return;
    let tracker: Tracker = found;
    // The due queries already skip these owners; this covers every other
    // way a check starts (a queued check, recovery, a basket, purchase-arm).
    const hold = ownerCheckHold(tracker.user_id);
    if (hold) {
      logger.info({ trackerId: tracker.id, trackerUrlId: seller.id, userId: tracker.user_id, hold }, 'check_skipped_owner_held');
      return;
    }

    const channels = getEnabledChannels(tracker.user_id);

    // Send an alert and record where it went (its cooldown rows). Awaited,
    // so a failure fails the check, unless the caller asked for alerts in
    // the background: then the check ends once the reading is written, and
    // a failure is logged here. Everything before the send (pending
    // confirmation, the decision itself) runs in order either way.
    const deliver = async (send: () => Promise<string[]>, record: (sent: string[]) => void): Promise<void> => {
      if (!opts.alertsInBackground) {
        record(await send());
        return;
      }
      const run: Promise<void> = send().then(sent => {
        try {
          record(sent);
        } catch (err) {
          // The send went out; only its record (the cooldown rows) is
          // missing. A seller deleted meanwhile leaves nothing to record
          // it against, and nothing to cool down.
          if (!getTrackerUrlById(seller.id)) {
            // err kept: it is the foreign key's, unless something else failed too.
            logger.info({ trackerId: tracker.id, trackerUrlId: seller.id, channels: sent, err }, 'Price alert sent in the background; its seller was deleted meanwhile, so it is not recorded');
            return;
          }
          logger.error({ trackerId: tracker.id, trackerUrlId: seller.id, channels: sent, err }, 'Price alert sent in the background, but recording it failed');
        }
      }, err => {
        logger.error({ trackerId: tracker.id, trackerUrlId: seller.id, err }, 'Price alert sent in the background failed');
      }).catch(err => {
        // The seller lookup itself failed: still a logged failure, never an
        // unhandled rejection.
        logger.error({ trackerId: tracker.id, trackerUrlId: seller.id, err }, 'Price alert sent in the background, but recording it failed');
      });
      backgroundAlerts.add(run);
      void run.finally(() => backgroundAlerts.delete(run));
    };

    logger.info(
      { trackerId: tracker.id, trackerUrlId: seller.id, sellerUrl: seller.url },
      'Checking seller',
    );

    let priceSaved = false;
    try {
      if (!getOutcome) noteLoad(seller.url);
      const outcome = getOutcome
        ? await getOutcome(seller, tracker)
        : await extractPrice(seller.url, tracker.css_selector, {
          sellerId: seller.id,
          condition: seller.condition,
          policy: policyForItem(tracker),
          ...(isPrivateItem(tracker) && hasSentLink(seller.id) ? { sameShopOnly: true } : {}),
        });
      if (wasDeleted(seller)) return undefined;

      // Affirmative out-of-stock (phase 4): a HEALTHY state, not a failure.
      // No price row (a cached list price on a dead page is not a price),
      // failures reset, status stays active — so the scheduler keeps
      // polling and the out_of_stock -> in_stock transition below can fire
      // the restock alert. Pending plausibility state is cleared: the price
      // that needed confirming no longer exists.
      // ('outOfStock' in outcome) rather than the isOutOfStock() helper:
      // many scheduler tests mock the extractor module with a factory that
      // only provides extractPrice, and an imported helper would arrive
      // undefined there. The bare `in` check narrows the union both ways
      // (a compound `&& outcome.outOfStock` would break the negative
      // narrowing after the early return).
      if ('outOfStock' in outcome) {
        const wentOos = seller.availability !== 'out_of_stock';
        // The label changed while the page loaded: this is the old label's
        // offer, and says nothing about the new one's stock.
        const relabelled = (getTrackerUrlById(seller.id) ?? seller).condition !== seller.condition;
        updateTrackerUrl(seller.id, {
          last_checked_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
          ...HEALTHY_SELLER_RESET,
          pending_confirmation_price: null,
          pending_confirmation_at: null,
          ...(relabelled ? {} : { availability: 'out_of_stock' as const }),
          ...(wentOos && !relabelled
            ? { availability_changed_at: new Date().toISOString().replace('T', ' ').slice(0, 19) }
            : {}),
        });
        refreshTrackerAggregates(tracker.id);
        if (wentOos && !relabelled) storeSoldOut(tracker.id);
        // Only the item's own made-up name, never a public page's title: that
        // comes from a priced read (below).
        if (seller.position === 0) {
          try {
            adoptScrapedTitle(tracker, null, outcome.title);
          } catch (err) {
            logger.warn({ trackerId: tracker.id, err }, 'Could not name an item after its sold-out page');
          }
        }
        logger.info(
          { trackerId: tracker.id, trackerUrlId: seller.id, transition: wentOos },
          'Seller is out of stock (no alert; badge only)',
        );
        if (outcome.picture?.fromProduct) takePicture(seller, outcome.picture.url, normalizeTrackerUrl(outcome.finalUrl));
        return 'read';
      }
      const result = outcome;

      // Snapshot daily-min history BEFORE recording this scrape: record-low
      // evaluation must compare the candidate against PRIOR observations
      // only (deal-intelligence phase 1). Cheap — one indexed GROUP BY over
      // this tracker's rows.
      const priorDailyMins = getDailyMinHistoryForTracker(tracker.id);

      // The AI gate. An AI-fallback reading on a seller with no deterministic
      // price yet has nothing to be checked against, and page text can steer
      // the model. It saves nothing shared: no price_history row, no seller
      // last_price or availability (which would eat a later restock alert),
      // no tracker price or lows (which would suppress later genuine alerts
      // on other sellers). Only the check itself is recorded as healthy, and
      // the would-be price is logged (the call's token cost is logged by the
      // AI client as ai_call_ok). A deterministic read later opens the gate.
      if (result.strategy === AI_FALLBACK_SOURCE && !hasDeterministicPriceForSeller(seller.id)) {
        updateTrackerUrl(seller.id, {
          last_checked_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
          ...HEALTHY_SELLER_RESET,
        });
        refreshTrackerAggregates(tracker.id);
        logger.info(
          { trackerId: tracker.id, trackerUrlId: seller.id, price: result.price, currency: result.currency },
          'ai_fallback_gated: no deterministic price for this seller yet; reading not stored or acted on',
        );
        return 'read';
      }

      // The key of the page this price was read on: the final URL of the page
      // the fetch actually loaded (after redirects; on the CSS-selector path,
      // where its load landed), never anything the page says about itself (a
      // canonical link, og:url, JSON-LD url). Public prices, history and
      // Deals count this price on that page only, so a seller on another
      // site can't put its prices on a product's page. '' when the read
      // can't name its page: the page was no longer on that key when its
      // HTML was read (a script moved it), or the CSS load got an error
      // answer. No public page counts it, and the start-up fill, which keys
      // only NULLs, leaves it so.
      const readOn = result.readOnUrl === undefined ? result.finalUrl : result.readOnUrl;
      const pageKey = (readOn === null ? null : normalizeTrackerUrl(readOn)) ?? '';
      // The strategy, or '<strategy>-held' for a page-wide read far from the
      // seller's structured price (page-wide-hold.ts). The row, the seller
      // and any alert from this read all carry it, so no public surface
      // counts a held read; the owner's own views and alerts are unchanged.
      const source = sourceToRecord({ trackerId: tracker.id, trackerUrlId: seller.id }, result.strategy, result.price);
      const held = source !== result.strategy;
      // The reading's currency is its store's: the page it was read on, as
      // for its key (a share link counts as where it led; on the CSS-selector
      // path finalUrl is the link as asked for, readOnUrl where it landed),
      // not what a strategy assumed ('USD' for every structured read) or the
      // model said. Its alerts and their record-low or restock lines too.
      const currency = currencyFor(readOn || result.finalUrl || seller.url);
      // The model's currency is page text it read, so it never decides; but
      // a store outside the table (lib/currency.ts) that prices in another
      // currency only shows up here, so a disagreement is logged.
      if (result.strategy === AI_FALLBACK_SOURCE && result.modelCurrency && result.modelCurrency !== currency) {
        logger.warn(
          { trackerId: tracker.id, trackerUrlId: seller.id, storeCurrency: currency, modelCurrency: result.modelCurrency },
          'ai_fallback_currency_mismatch: stored the store\'s currency, not the model\'s',
        );
      }
      // A target another app sent, in another currency than this price, decides
      // nothing about this read. And one its owner changed during the load
      // counts as it is now: the old one may have been such a target. Nor is it
      // the limit of a purchase, which is read again when one is armed.
      let foreign: ReturnType<typeof foreignTarget> = null;
      if (isPrivateItem(tracker)) {
        foreign = foreignTarget(tracker.id, seller.id, { currency, placed: pageKey !== '', short: isShortLinkUrl(seller.url) });
        tracker = { ...tracker, threshold_price: foreign ? null : getTrackerById(tracker.id)?.threshold_price ?? null };
        if (foreign) {
          tracker.buy_armed = 0;
          logger.info({ trackerId: tracker.id, trackerUrlId: seller.id, currency, foreign }, 'The target another app sent is not in this currency');
        }
      }
      // What decides the alerts is read now, not before the page load: the
      // user may have changed the setting or a label meanwhile. A label
      // changed meanwhile makes this the old label's offer: nothing is sent
      // for it, and the next read still counts as the first under the new one.
      const nowTracker = getTrackerById(tracker.id) ?? tracker;
      const nowSeller = getTrackerUrlById(seller.id) ?? seller;
      const relabelledMeanwhile = nowSeller.condition !== seller.condition;
      const counts = storeCounts(nowTracker, nowSeller) && !relabelledMeanwhile;

      // The price only moved because another offer is read: the store's last
      // reading is from before conditions were told apart, and is that of an
      // offer its label doesn't take (otherOfferPrice). This price is then
      // the starting point, not a drop: it's recorded, nothing is announced
      // on this check, and from the next one on it alerts like any other.
      const otherOfferBefore =
        seller.condition === 'new' && seller.last_price !== null &&
        result.otherOfferPrice === seller.last_price && result.price < seller.last_price &&
        lastReadBeforeConditions(seller.id);
      if (otherOfferBefore) {
        logger.info(
          { trackerId: tracker.id, trackerUrlId: seller.id, price: result.price, before: seller.last_price },
          'Reading another offer than before (the new one); not announced as a drop',
        );
      }

      // The price the user had already seen when this store started to count
      // (db/condition-changes.ts): nothing is sent for it until it goes
      // lower, or above the target and back. After a relabel (which leaves
      // the stock state unknown) the last price may be another offer's, so
      // the first one read under the new label takes its place.
      const quiet = nowSeller.quiet_price ?? null;
      const firstSinceRelabel = quiet !== null && !relabelledMeanwhile && nowSeller.availability === 'unknown';
      // A possible misread is confirmed by the next low read. A newer alert
      // rule makes far more prices wait like that, so on its items one that is
      // far below even the price that waits confirms nothing: it waits itself.
      const hadPending = seller.pending_confirmation_at !== null;
      const confirms = hadPending && !(
        (tracker.below_usual_pct !== null || tracker.any_drop === 1) && seller.pending_confirmation_price !== null
        && isPlausibilityGuardSuspicious(result.price, [seller.pending_confirmation_price], config.plausibilityGuardDropThreshold)
      );
      let quietNow = quiet;
      if (quiet !== null && !relabelledMeanwhile) {
        quietNow = firstSinceRelabel || otherOfferBefore ? result.price : quietAfter(quiet, result.price, {
          target: foreign ? null : nowTracker.threshold_price,
          restocked: counts && seller.availability === 'out_of_stock',
          priorPrices: getRecentSuccessfulPricesForSeller(seller.id, PLAUSIBILITY_GUARD_MEDIAN_WINDOW - 1),
          confirming: confirms,
        });
      }
      // Below the mark isn't seen before, even while the mark is kept: the
      // misread guard below then holds it for the next read to confirm.
      const alreadySeen = quietNow !== null && result.price >= quietNow;
      if (alreadySeen) {
        logger.info({ trackerId: tracker.id, trackerUrlId: seller.id, price: result.price, quiet: quietNow }, 'Price already seen when this store started to count; not announced');
      }
      const record = () => addPriceRecord(tracker.id, result.price, currency, seller.id, source, pageKey);
      // The first good read of an item another app added without a target sets
      // one (db/app-adds.ts), together with the read. The alerts below don't
      // see it: `tracker` is from before.
      const reading = !isPrivateItem(tracker) ? record() : getDb().transaction(() => {
        const row = record();
        const target = setFirstTarget(tracker.id, seller.id, {
          price: result.price, currency, byAi: result.strategy === AI_FALLBACK_SOURCE, doubted: held || inDoubt(seller.id, result.price), counts, placed: pageKey !== '',
        });
        if (target !== null) logger.info({ trackerId: tracker.id, trackerUrlId: seller.id, target }, 'First target set');
        return row;
      })();

      // A successfully priced page is an in-stock signal (phase 4). The
      // prior state decides whether this scrape is a restock transition;
      // 'unknown' adopts silently (never alerts).
      const priorAvailability = seller.availability;
      updateTrackerUrl(seller.id, {
        last_price: result.price,
        page_key: pageKey,
        // Which strategy read it: only some count publicly (lib/public-sources.ts).
        last_source: source,
        last_checked_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
        ...HEALTHY_SELLER_RESET,
        quiet_price: quietNow,
        availability: relabelledMeanwhile ? 'unknown' : 'in_stock',
        ...(priorAvailability !== 'in_stock' && !relabelledMeanwhile
          ? { availability_changed_at: new Date().toISOString().replace('T', ' ').slice(0, 19) }
          : {}),
      });
      priceSaved = true;

      // If this was the primary seller (position=0), re-normalize using
      // the finalUrl Playwright resolved. Short links (a.co/d/xyz) now
      // map to their actual product page so overlap matching works.
      if (seller.position === 0) {
        const normalized = normalizeTrackerUrl(result.finalUrl);
        if (normalized !== tracker.normalized_url) {
          updateTrackerNormalizedUrl(tracker.id, normalized);
        }
      }

      // A tracker added with a made-up name ("Amazon Product B0...") gets the
      // page's real title once a primary-seller scrape reads one. Never fatal.
      // (Out-of-stock pages return earlier: they only replace the item's own
      // made-up name.) The page is found by the key
      // of the page just fetched, not the tracker's stored one. Only when the
      // HTML was read on that page: not when it can't name its page
      // (readOnUrl null), and not when a CSS-selector load landed on another
      // product (its finalUrl is the requested URL), since that title is the
      // other page's. Nor from a held read: it may be a page that no longer
      // shows the product, whose <title> says so.
      const titleKey = normalizeTrackerUrl(result.finalUrl);
      if (seller.position === 0 && result.title && pageKey !== '' && pageKey === titleKey && !held) {
        try {
          adoptScrapedTitle(tracker, titleKey, result.title);
        } catch (err) {
          logger.warn({ trackerId: tracker.id, err }, 'Could not adopt the scraped title as the product name');
        }
      }

      if (firstSinceRelabel || relabelledMeanwhile) keepProjectsQuiet(tracker.id, () => refreshTrackerAggregates(tracker.id));
      else refreshTrackerAggregates(tracker.id);

      // What the newer rules make of it. Before anything is awaited, so that
      // the item's other stores' checks can't come in between.
      const news = newsUnderRules({
        trackerId: tracker.id,
        trackerUrlId: seller.id,
        readingId: reading.id,
        price: result.price,
        currency,
        counts,
        held,
        startsOver: firstSinceRelabel || otherOfferBefore,
        restocked: priorAvailability === 'out_of_stock',
        quiet: alreadySeen || otherOfferBefore,
      });
      const alerted = { trackerId: tracker.id, price: result.price, currency, held, news };

      // Project basket re-eval — fire-and-forget for every active project
      // containing this tracker. Independent of AI flag.
      const activeProjectIds = otherOfferBefore || relabelledMeanwhile ? [] : getActiveProjectIdsForTracker(tracker.id);
      for (const projectId of activeProjectIds) {
        void evaluateAndFireForProject(projectId).catch(() => {
          // firer logs internally — outer catch is the fire-and-forget backstop
        });
      }

      logger.info(
        { trackerId: tracker.id, trackerUrlId: seller.id, price: result.price, strategy: result.strategy, source },
        'Seller price check complete',
      );

      // Per-seller threshold + cooldown + fanout. The threshold on the
      // tracker applies to every seller — any seller dropping below it is
      // news worth an alert.
      // Gate alerts on `result.price > 0`. A zero (or sub-cent) price
      // never represents a real product offer — it's the signature of a
      // page-parse glitch (e.g., a regex matching "$0" in promo copy).
      // The plausibility guard below cannot defend against a 0 price
      // alone because `getRecentSuccessfulPricesForSeller` filters
      // `price > 0`, so the just-recorded zero row is absent and
      // `recentPrices.slice(1)` would discard a real prior price. Block
      // here instead.
      const thresholdHit =
        counts && !otherOfferBefore && !alreadySeen &&
        !!tracker.threshold_price &&
        result.price > 0 &&
        result.price <= tracker.threshold_price;

      // Record-low evaluation (deal-intelligence phase 1). Fires even when no
      // threshold is set — but only for 'new'-condition sellers (the history
      // basis excludes warehouse/refurb, so comparing their prices against it
      // would be apples-to-oranges) and never for the zero/glitch prices the
      // threshold gate also blocks. Shares the plausibility-guard path below:
      // a misread "$4.12 all-time low" gets held for confirmation exactly
      // like a misread threshold hit. Only in the tracker's own currency: the
      // history counts only readings in it (getDailyMinHistoryForTracker), so
      // a seller in another store's currency has nothing to compare with.
      let low: LowAlert | null = null;
      if (
        counts && !otherOfferBefore && !alreadySeen && result.price > 0 && tracker.low_alert_mode !== 'off'
        && currency === storeCurrency(tracker.normalized_url, tracker.url)
      ) {
        const stats = computePriceStats(priorDailyMins, Date.now());
        const tier = evaluateLowTier(result.price, stats, tracker.low_alert_mode);
        if (tier) {
          low = { tier, context: formatLowContext(tier, stats, currency) };
          logger.info(
            { trackerId: tracker.id, trackerUrlId: seller.id, price: result.price, tier, spanDays: stats.spanDays },
            'Record-low price detected',
          );
        }
      }

      // Restock transition (phase 4): out_of_stock -> priced. One alert per
      // transition, and it REPLACES any threshold/record-low alert this tick
      // — "back in stock at $X" is the news; the price rides along. The
      // per-(tracker,seller,channel) cooldown applies as usual.
      const restocked = counts && priorAvailability === 'out_of_stock' && result.price > 0;

      if (restocked) {
        if (!hasAnyChannel(channels)) {
          logger.warn(
            { trackerId: tracker.id, trackerUrlId: seller.id, price: result.price },
            'Seller back in stock but no notification channels are configured — alert skipped',
          );
        } else {
          // Threshold framing is suppressed on restock alerts (a restock
          // above target would otherwise render negative "savings").
          const restockTracker = { ...buildAlertTracker(tracker, seller, result.price), threshold_price: null };
          const targetNote =
            tracker.threshold_price && result.price <= tracker.threshold_price
              ? ' — at/below your target'
              : '';
          const restockInfo: LowAlert = {
            tier: 'back_in_stock',
            context: `Back in stock at ${formatMoney(result.price, currency)}${targetNote}`,
          };
          await deliver(
            () => tellingRules(alerted, () => firePriceAlerts(restockTracker, result.price, channels, seller, manual, restockInfo, held, currency, { news, only: false })),
            sentChannels => {
              for (const channel of sentChannels) {
                addNotification(tracker.id, result.price, tracker.threshold_price ?? 0, channel, seller.id, 'back_in_stock', pageKey, source, { news, only: false });
              }
            },
          );
        }
      } else if (thresholdHit || low || news.length > 0) {
        const newer = { news, only: !thresholdHit && !low };
        if (!hasAnyChannel(channels)) {
          logger.warn(
            {
              trackerId: tracker.id,
              trackerUrlId: seller.id,
              sellerUrl: seller.url,
              userId: tracker.user_id,
              currentPrice: result.price,
              thresholdPrice: tracker.threshold_price,
            },
            'Seller price is worth an alert but no notification channels are configured — alert skipped',
          );
        } else {
          // Cooldown is per-(tracker, seller, channel): "don't spam the
          // same seller on the same channel" — but Amazon dropping
          // doesn't silence a subsequent Newegg drop, and Discord
          // firing doesn't silence ntfy on the same seller. The
          // per-channel gate runs inside firePriceAlerts. Manual
          // actions (Check Now button, adding a new seller) pass
          // manual=true to ignore the gate entirely.
          const recentPrices = getRecentSuccessfulPricesForSeller(
            seller.id,
            PLAUSIBILITY_GUARD_MEDIAN_WINDOW,
          );
          // The just-recorded scrape is in history now; drop it from
          // the baseline so we compare the new price against PRIOR
          // observations, not against itself.
          const baselineHistory = recentPrices.slice(1);
          const medianBaseline = computePlausibilityBaseline(baselineHistory);
          const suspicious = isPlausibilityGuardSuspicious(
            result.price,
            baselineHistory,
            config.plausibilityGuardDropThreshold,
          );

          const fireThresholdAlert = () => deliver(
            () => tellingRules(alerted, () => firePriceAlerts(buildAlertTracker(tracker, seller, result.price), result.price, channels, seller, manual, low, held, currency, newer)),
            sentChannels => {
              for (const channel of sentChannels) {
                // threshold_price 0 = "no threshold" (column is NOT NULL);
                // alert_type records why this alert fired. A hit that is ALSO
                // a record low stays 'threshold' — the low context rides along
                // in the message body. One only for the newer rules is stored
                // as such (addNotification).
                addNotification(
                  tracker.id,
                  result.price,
                  tracker.threshold_price ?? 0,
                  channel,
                  seller.id,
                  thresholdHit ? 'threshold' : low?.tier,
                  pageKey,
                  source,
                  newer,
                );
              }
            },
          );

          if (suspicious && !confirms) {
            // First time we've seen this — record pending state and
            // suppress alert. Confirmation comes from the next
            // successful scrape (timed re-scrape, or the next regular
            // cron tick as a fallback).
            updateTrackerUrl(seller.id, {
              pending_confirmation_price: result.price,
              pending_confirmation_at: new Date()
                .toISOString()
                .replace('T', ' ')
                .slice(0, 19),
            });
            logger.info(
              {
                trackerId: tracker.id,
                trackerUrlId: seller.id,
                price: result.price,
                medianBaseline,
                baselineSamples: baselineHistory.length,
                threshold: config.plausibilityGuardDropThreshold,
              },
              'Suspicious price detected, awaiting confirmation',
            );
            scheduleConfirmationRescrape(seller.id);
          } else if (suspicious) {
            // Two suspicious-and-below-threshold reads in a row.
            // Treat as confirmed; clear pending and fire alert.
            updateTrackerUrl(seller.id, {
              pending_confirmation_price: null,
              pending_confirmation_at: null,
            });
            logger.info(
              {
                trackerId: tracker.id,
                trackerUrlId: seller.id,
                firstPrice: seller.pending_confirmation_price,
                secondPrice: result.price,
              },
              'Confirmation matched, firing alert',
            );
            await fireThresholdAlert();
          } else if (hadPending) {
            // Pending was set, but the new read is plausible. Either
            // (a) the new price is back to normal (transient anomaly,
            // discard alert) or (b) the new price is also low but
            // within plausibility (real drop, has been confirmed).
            // The "below threshold" branch we're in already implies
            // the price is alert-worthy, so this is case (b): fire.
            updateTrackerUrl(seller.id, {
              pending_confirmation_price: null,
              pending_confirmation_at: null,
            });
            await fireThresholdAlert();
          } else {
            // Not suspicious, no pending — normal alert path.
            await fireThresholdAlert();
          }
        }
      } else if (seller.pending_confirmation_at !== null) {
        // Pending flag was set on a prior tick when price was below
        // threshold; this scrape brought it back above threshold, so
        // the prior observation was a transient anomaly. Clear the
        // flag and log — no alert.
        updateTrackerUrl(seller.id, {
          pending_confirmation_price: null,
          pending_confirmation_at: null,
        });
        logger.warn(
          {
            trackerId: tracker.id,
            trackerUrlId: seller.id,
            firstPrice: seller.pending_confirmation_price,
            secondPrice: result.price,
            thresholdPrice: tracker.threshold_price,
          },
          'Confirmation diverged, alert suppressed',
        );
      }
      // The product's picture, under the title's conditions (above): only from
      // the page that was asked for, and never from a reading in doubt.
      if (result.picture && pageKey === titleKey && !held) {
        takePicture(seller, result.picture.url, pageKey, result.price);
      }
      return 'read';
    } catch (err) {
      if (wasDeleted(seller)) return undefined;
      const errorMsg = err instanceof Error ? err.message : String(err);

      // The shared Shopify pool is backing off: the check was deferred, not
      // failed. Leave last_checked_at, the failure count, status and kind
      // alone, so it stays due and is retried when the backoff ends (tick()
      // skips it until then). Say so on a healthy seller; a seller already
      // failing or blocked keeps its real message showing.
      if (err instanceof ShopifyThrottledError) {
        if (seller.consecutive_failures === 0 && seller.status !== 'blocked') {
          updateTrackerUrl(seller.id, { last_error: errorMsg });
          refreshTrackerAggregates(tracker.id);
        }
        logger.info(
          { trackerId: tracker.id, trackerUrlId: seller.id, until: new Date(err.until).toISOString() },
          'Seller check deferred: Shopify pool backing off',
        );
        return 'put_off';
      }

      // A failed check by hand changes nothing about how the store is doing
      // or when it's checked next, last_checked_at included. A healthy store
      // gets a note; one already failing keeps its own message.
      if (manual && !opts.counts) {
        const now = getTrackerUrlById(seller.id);
        // The page was read; something after it broke, such as recording an alert.
        if (priceSaved) {
          logger.error({ trackerId: tracker.id, trackerUrlId: seller.id, err }, 'Seller check by hand read the price, but failed after it');
          return 'read';
        }
        if (now && now.status === 'active' && now.consecutive_failures === 0) {
          updateTrackerUrl(seller.id, { last_error: FAILED_BY_HAND_NOTE });
          refreshTrackerAggregates(tracker.id);
        }
        const failureKind = classifyFailure(err);
        logger.error(
          {
            trackerId: tracker.id,
            trackerUrlId: seller.id,
            failureKind,
            status: now?.status,
            err: errorMsg,
            ...(failureKind === 'internal' && err instanceof Error ? { stack: err.stack } : {}),
            ...(err instanceof EgressBlockedError ? { reason: err.reason } : {}),
          },
          'Seller price check by hand failed; not counted',
        );
        return 'failed';
      }

      // Retailer WAF blanket-blocking our IP is a distinct state from
      // "the scrape flaked": no retry is going to clear it, and
      // counting it as a flaky failure would (a) eventually trip the
      // error-alert spam path, and (b) make stat counters lie about
      // how many trackers are actually broken. Move the seller straight
      // to 'blocked' with a friendly message, leave consecutive_failures
      // alone, suppress the error alert. Manual "Check Now" can still
      // re-test if the block lifts.
      if (err instanceof ScrapeError && err.retailerBlocked) {
        updateTrackerUrl(seller.id, {
          last_checked_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
          last_error: RETAILER_BLOCKED_ERROR_MESSAGE,
          status: 'blocked',
          failure_kind: 'blocked',
          // Reset the failure counter so a seller that flipped from
          // 'error' (real scrape failures) to 'blocked' (WAF block) is
          // no longer counted in errored_seller_count or "Errors" UI.
          // Blocked is a distinct state, not an error condition.
          consecutive_failures: 0,
        });
        refreshTrackerAggregates(tracker.id);
        logger.warn(
          {
            trackerId: tracker.id,
            trackerUrlId: seller.id,
            sellerUrl: seller.url,
            httpStatus: err.httpStatus,
          },
          'Seller marked blocked — retailer WAF rejected request',
        );
        return 'failed';
      }

      const failures = seller.consecutive_failures + 1;
      const failureKind = classifyFailure(err);
      // Read again now: an item paused or bought while the page loaded is
      // one nobody is waiting on (nor is an item or a store deleted
      // meanwhile).
      // It gets no problem alert, and its store keeps its place, so that a
      // failure after the item is resumed is still told once.
      const statusNow = getTrackerById(tracker.id)?.status;
      const stopped = statusNow === undefined || statusNow === 'paused' || statusNow === 'purchased' || !getTrackerUrlById(seller.id);
      const backoff = stopped ? null : nextDormantState(seller, failureKind, failures);
      const newStatus = backoff ? 'dormant' : seller.status;
      // What the user sees: a plain message for blocked / challenge / gone /
      // not allowed / our own faults; our scrape errors' detail otherwise.
      // The log below keeps the raw message either way.
      const shownError = storedFailureMessage(failureKind, err);

      updateTrackerUrl(seller.id, {
        last_checked_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
        last_error: shownError,
        consecutive_failures: failures,
        failure_kind: storedFailureKind(failureKind),
        status: newStatus,
        ...(backoff ? { dormant_step: backoff.step, next_retry_at: backoff.nextRetryAt } : {}),
      });
      refreshTrackerAggregates(tracker.id);

      logger.error(
        {
          trackerId: tracker.id,
          trackerUrlId: seller.id,
          failures,
          failureKind,
          status: newStatus,
          dormantStep: backoff?.step,
          nextRetryAt: backoff?.nextRetryAt,
          err: errorMsg,
          ...(failureKind === 'internal' && err instanceof Error ? { stack: err.stack } : {}),
          ...(err instanceof EgressBlockedError ? { reason: err.reason } : {}),
        },
        'Seller price check failed',
      );

      // Notify exactly once, on the transition into dormant; retries while
      // dormant stay silent until one succeeds.
      if (backoff?.entered) {
        if (!hasAnyChannel(channels)) {
          logger.warn(
            { trackerId: tracker.id, trackerUrlId: seller.id, userId: tracker.user_id },
            'Seller went dormant but no notification channels are configured — alert skipped',
          );
        } else {
          const alertTracker = buildAlertTracker(tracker, { ...seller, last_error: shownError, consecutive_failures: failures }, null);
          await fireErrorAlerts(alertTracker, problemAlertText(failureKind), channels);
        }
      }
      return 'failed';
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (errorMsg.includes('FOREIGN KEY constraint failed')) {
      logger.warn({ trackerUrlId }, 'Seller was deleted during scrape, skipping');
      return undefined;
    }
    throw err;
  }
}

/** As CheckOutcome, or 'asked': the patient browser will check it later. */
export type CheckResult = CheckOutcome | 'asked';

/**
 * Entry point for the manual "Check Now" button on TrackerDetail and the
 * "Check All Now" button on the /errors page. Fans the request out to
 * every seller for the tracker, and says how it went at each, by id. One
 * that nothing is known of is left out.
 */
export async function checkTracker(trackerId: number): Promise<Record<number, CheckResult>> {
  const { getTrackerUrlsForTracker } = await import('../db/queries.js');
  const sellers = getTrackerUrlsForTracker(trackerId);
  const results: Record<number, CheckResult> = {};
  await Promise.all(sellers.map(async s => {
    const result = await enqueueSellerCheck(s.id, true);
    if (result) results[s.id] = result;
  }));
  return results;
}

/**
 * Sellers queued or running, keyed by id, with the promise of their check.
 * Every check goes through enqueueSellerCheck, so a seller is never queued
 * twice: last_checked_at only moves when a check ENDS, and before this the
 * minute tick re-queued a slow seller on every pass, so one bad page ran
 * 2-3 times back to back and hit the failure limit within minutes.
 */
const inFlight = new Map<number, Promise<CheckOutcome | undefined>>();

/**
 * Queue a check of one seller on the shared p-queue unless it is already
 * queued or running, in which case the caller gets the existing check's
 * promise (so Check Now waits for the tick's run instead of starting a
 * second one). The check that started first decides: a scheduled one that
 * Check Now joins keeps its cooldown and counts if it fails; one by hand
 * that the tick joins doesn't, and the store, still due, is checked again on
 * the next tick.
 * Manual checks jump the queue (priority 1) so the button doesn't wait
 * behind a tick.
 */
export function enqueueSellerCheck(sellerId: number, manual: boolean = false, opts: CheckOptions = {}): Promise<CheckResult | undefined> {
  const existing = inFlight.get(sellerId);
  if (existing) return existing;
  // A patient-browser seller is never loaded by the server (the store turns
  // the server away). Check Now, confirmations and recovery ask the box for
  // a check as soon as its pacing allows instead; the result arrives later.
  // Routing writes to the DB; a failure there is a rejected promise like any
  // other check failure, never a throw out of a tick's loop.
  try {
    if (routesToBrowserBox(sellerId)) {
      requestBoxCheck(sellerId, Date.now(), manual && !opts.counts);
      return Promise.resolve('asked');
    }
  } catch (err) {
    return Promise.reject(err);
  }
  const run = queue
    .add(() => checkTrackerUrl(sellerId, manual, undefined, opts), { priority: manual ? 1 : 0 })
    .then(outcome => outcome || undefined)
    .finally(() => {
      inFlight.delete(sellerId);
    });
  inFlight.set(sellerId, run);
  return run;
}

let slotReads = 0;

/**
 * Run a page read for "Several links" (many-links/goes.ts) on the queue the
 * checks share, so all page loads together keep to one limit. It lets every
 * check go first until `patientUntil`; from then on it is next, so it waits
 * at most for the checks already running.
 */
export async function inScrapeSlot<T>(read: () => Promise<T>, patientUntil: number): Promise<T> {
  const id = `many-links-${++slotReads}`;
  let started = false;
  const patience = patientUntil - Date.now();
  const raise = setTimeout(() => { if (!started) queue.setPriority(id, 2); }, Math.max(0, patience));
  try {
    return await queue.add(() => {
      started = true;
      return read();
    }, { id, priority: patience > 0 ? -1 : 2 }) as T;
  } finally {
    clearTimeout(raise);
  }
}

/**
 * Shopify-pool sellers that tick() queued and that haven't finished yet.
 * (Check Now and confirmations aren't counted; they're user-driven or rare.)
 */
const shopifyQueued = new Set<number>();
function shopifyInFlight(): number {
  return shopifyQueued.size;
}

/** Fire-and-forget form for the scheduler's own callers: logs, never throws. */
function enqueueInBackground(sellerId: number, reason: string): void {
  enqueueSellerCheck(sellerId).catch(err => {
    logger.error(
      { trackerUrlId: sellerId, reason, err: err instanceof Error ? err.message : String(err) },
      'Seller check failed outside the scrape error path',
    );
  });
}

/** Test hook: ids currently queued or running. */
export function _inFlightSellerIds(): number[] {
  return [...inFlight.keys()];
}

export function tick(): void {
  // Send any email alert batches whose window has closed. Runs every tick,
  // before the due check, since a quiet minute is when batches come due.
  flushEmailOutbox().catch(err => {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Email outbox flush failed');
  });

  // The patient browser's routing, planning, expiry and verify pings. Runs
  // when the feature is off too, so turning it off routes sellers back.
  try {
    browserBoxTick(Date.now());
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Patient browser tick failed');
  }

  const due = getDueTrackerUrls();
  if (due.length === 0) return;

  let skipped = 0;
  let shopifyDeferred = 0;
  // Sellers whose check goes through the Shopify pool (known Shopify stores,
  // and product URLs not known to be elsewhere): none while it backs off;
  // otherwise only as many per tick as the pool's gap lets out in a minute, so a backlog
  // (say, after a backoff) doesn't fill the shared workers with gap waits
  // and stall every other store's checks. The rest stay due for later ticks.
  let shopifyRoom = shopifyBackoffUntil() !== null
    ? 0
    : Math.max(1, Math.floor(60_000 / shopifyPoolSettings().minGapMs)) - shopifyInFlight();
  for (const seller of due) {
    if (inFlight.has(seller.id)) {
      skipped++;
      continue;
    }
    if (usesShopifyPool(seller.url)) {
      if (shopifyRoom <= 0) {
        shopifyDeferred++;
        continue;
      }
      shopifyRoom--;
      enqueueInBackground(seller.id, 'tick');
      const check = inFlight.get(seller.id);
      if (!check) continue; // not queued: it failed, or went to the patient browser
      shopifyQueued.add(seller.id);
      const done = () => { shopifyQueued.delete(seller.id); };
      check.then(done, done); // errors are logged by enqueueInBackground
      continue;
    }
    enqueueInBackground(seller.id, 'tick');
  }
  logger.debug({ due: due.length, skippedInFlight: skipped, shopifyDeferred }, 'Due sellers queued');
}

/**
 * Schedule a confirmation re-scrape of the given seller after a base
 * delay plus jitter (default 90s + uniform 0-90s). Uses the existing
 * p-queue so concurrency limits still apply. The setTimeout reference
 * is intentionally not retained — confirmations are best-effort and
 * the restart recovery path picks up any pending state if the timer
 * is lost (process exit, hot reload, etc.).
 */
function scheduleConfirmationRescrape(sellerId: number): void {
  const delayMs =
    PLAUSIBILITY_CONFIRM_DELAY_BASE_MS +
    Math.random() * PLAUSIBILITY_CONFIRM_DELAY_JITTER_MS;
  setTimeout(() => {
    enqueueInBackground(sellerId, 'plausibility_confirmation');
  }, delayMs);
}

/**
 * On scheduler startup, scan for sellers whose pending_confirmation_at
 * is stale (older than PLAUSIBILITY_RESTART_STALE_AGE_MS) and re-enqueue
 * a check. Younger pending flags are left alone — the next regular cron
 * tick (≤1 min away) acts as the confirmation. We don't try to
 * reconstruct lost in-process setTimeouts because the cron tick is
 * cheap and idempotent.
 */
function recoverPendingConfirmations(): void {
  const pending = getSellersWithPendingConfirmation();
  if (pending.length === 0) return;

  const now = Date.now();
  let recovered = 0;
  for (const seller of pending) {
    if (!seller.pending_confirmation_at) continue;
    const pendingAtMs = new Date(seller.pending_confirmation_at + 'Z').getTime();
    const ageMs = now - pendingAtMs;
    if (ageMs >= PLAUSIBILITY_RESTART_STALE_AGE_MS) {
      logger.info(
        {
          trackerId: seller.tracker_id,
          trackerUrlId: seller.id,
          pendingPrice: seller.pending_confirmation_price,
          pendingAgeMs: ageMs,
        },
        'Re-enqueueing stale pending confirmation after restart',
      );
      enqueueInBackground(seller.id, 'pending_confirmation_recovery');
      recovered++;
    }
  }

  if (recovered > 0) {
    logger.info({ recovered }, 'Pending confirmations recovered at startup');
  }
}

export function startScheduler(): void {
  recoverPendingConfirmations();
  // Re-send email batches a previous process claimed but never marked sent.
  recoverEmailOutbox().catch(err => {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Email outbox recovery failed');
  });
  task = scheduleJob('price checks', '* * * * *', tick, { timezone: 'UTC' });
  logger.info('Scheduler started (checking every minute)');
}

export function stopScheduler(): void {
  if (task) {
    task.stop();
    task = null;
    logger.info('Scheduler stopped');
  }
}
