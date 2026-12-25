import { Router, Request, Response } from 'express';
import { z } from 'zod';
import {
  getAllTrackers, getTrackerById, createTracker, updateTracker, deleteTracker,
  getRecentPricesForAllTrackers, getTrackerStats,
  getTrackerUrlsForTracker, addTrackerUrl, refreshTrackerAggregates,
  getOverlapForTracker, getOverlapCountsForUser,
  getSlugForTracker,
  searchTrackersByName,
  getTrackerUrlById, updateTrackerUrl, deletePriceHistoryForTrackerUrl, newestPriceRowId,
  type Tracker, type TrackerUrl,
} from '../db/queries.js';
import type { ScrapeOutcome } from '../scraper/extractor.js';
import { checkTracker, checkTrackerUrl, enqueueSellerCheck, getStrengthLimits } from '../scheduler/cron.js';
import {
  forgetLinkCheck, forgetPreview, rememberLinkCheck, rememberPreview, takeLinkCheck, takePreview, type LinkCheckKey,
} from '../scraper/preview-cache.js';
import { logger } from '../logger.js';
import { asyncRoute } from '../lib/http-errors.js';
import { BELOW_USUAL_CHOICES } from '../alerts/rules.js';
import { adviceWindowStart, compareDays, usualPriceOf } from '../ai/verdict.js';
import { getAdvice, getDailyLows } from '../db/advice.js';
import { relabelStore, removeStore, setCountAllConditions } from '../db/condition-changes.js';
import { alertRulesView, setAlertRules } from '../db/alert-rules.js';
import { changeLink, checkLink, isRefusal, readingOf, sawThis, type LinkCheck, type LinkRefusal } from '../db/link-change.js';
import { storeProblem } from '../db/problems.js';
import { addTag, removeTag, tagsOf } from '../db/tags.js';
import { getRecentLowTiers, getTrackerIdByNormalizedUrl } from '../db/queries.js';
import { canonicalSellerUrl, normalizeTrackerUrl } from '../lib/normalize-url.js';
import {
  computePriceStats,
  suggestThreshold,
  thresholdStaleness,
} from '../stats/price-stats.js';
import { cancelOpenIntentsForTracker } from '../db/purchase-intents.js';
import { extractPrice } from '../scraper/extractor.js';
import { AI_FALLBACK_SOURCE } from '../scraper/ai-fallback.js';
import { noteLoad, previewTurn, TooManyPreviewsError } from '../scraper/store-gap.js';
import { classifyFailure, plainFailureMessage } from '../scraper/failure-kind.js';
import { isBlockedRetailerHost } from '../scraper/blocked-retailers.js';
import { ShopifyThrottledError } from '../scraper/shopify-pool.js';
import { affiliateUrlOnObjects } from '../lib/serialize-affiliate.js';
import { ownerView, ownerViews } from './owner-view.js';
import { boxReadsUrl, hostOf } from '../scheduler/browser-box.js';
import { assertAllowedUrl, EgressBlockedError, NOT_ALLOWED, policyForRole } from '../net/egress.js';
import { currencyFor } from '../lib/currency.js';
import { textOf } from '../lib/text-length.js';

const router = Router();

const CONDITION_VALUES = ['new', 'warehouse', 'refurb', 'open_box'] as const;

const createSchema = z.object({
  name: textOf(1, 200),
  // Trimmed so the stored URL is the page the tracker checks (and the page
  // its preview read; see takePreview below).
  url: z.string().trim().url(),
  threshold_price: z.number().positive().nullable().optional(),
  check_interval_minutes: z.number().int().min(5).optional(),
  css_selector: z.string().nullable().optional(),
  // The primary seller's condition, set before its first observation (which
  // can be recorded, and alert, while the tracker is being created).
  condition: z.enum(CONDITION_VALUES).optional(),
});

const updateSchema = z
  .object({
    name: textOf(1, 200).optional(),
    // No url: the route refuses it (PUT_URL_REFUSED).
    threshold_price: z.number().positive().nullable().optional(),
    check_interval_minutes: z.number().int().min(5).optional(),
    css_selector: z.string().nullable().optional(),
    status: z.enum(['active', 'paused']).optional(),
    // Doorbuster fields (migration v14). All three are atomic — see refine
    // below. ISO strings (datetime-local from the UI is .toISOString()).
    doorbuster_start_at: z.string().nullable().optional(),
    doorbuster_end_at: z.string().nullable().optional(),
    doorbuster_interval_minutes: z.number().int().min(1).nullable().optional(),
    // Wishlist toggle (migration v16). Convenience path — the dedicated
    // PATCH /api/wishlist/items/:id is the primary flow but PUT here keeps
    // bulk-updates working uniformly.
    is_wishlisted: z.boolean().optional(),
    // Autonomous purchasing (migration v19). buy_armed arms/disarms the
    // buy-on-trigger flow; buy_quantity sets the Amazon cart quantity (min 1).
    buy_armed: z.boolean().optional(),
    buy_quantity: z.number().int().min(1).optional(),
    // Record-low alert mode (migration v20, deal-intelligence phase 1).
    low_alert_mode: z.enum(['all', 'record_only', 'off']).optional(),
    // Do refurbished, open-box and warehouse prices count (migration v48).
    // The row's 0/1 too: a client may send a tracker back as it came.
    count_all_conditions: z.union([z.boolean(), z.literal(0), z.literal(1)]).optional(),
    // Two more alert rules (migration v50). A client that doesn't know them
    // leaves them out, and nothing changes.
    below_usual_pct: z.literal(BELOW_USUAL_CHOICES).nullable().optional(),
    any_drop: z.union([z.boolean(), z.literal(0), z.literal(1)]).nullable().optional(),
  })
  .refine(
    data => {
      // The three doorbuster fields are atomic: either all three set
      // (turning the feature on) or all three null/absent (turning it off
      // or leaving it off). Mixed states are rejected so the UI can never
      // half-configure the window.
      const fields = [
        data.doorbuster_start_at,
        data.doorbuster_end_at,
        data.doorbuster_interval_minutes,
      ];
      const setCount = fields.filter(f => f !== undefined && f !== null).length;
      return setCount === 0 || setCount === 3;
    },
    {
      message:
        'doorbuster_start_at, doorbuster_end_at, and doorbuster_interval_minutes must all be set together',
    },
  );

/**
 * Refuse a store URL this user may not have checked: not http(s), or (for
 * non-admins) a host on a private or local address (net/egress.ts). Sends
 * the 400 and returns true when refused. The scrape checks again, after
 * resolving, on every request.
 */
async function urlRefused(req: Request, res: Response, url: string | undefined): Promise<boolean> {
  if (url === undefined) return false;
  try {
    await assertAllowedUrl(url, policyForRole(req.user?.role));
    return false;
  } catch (err) {
    if (!(err instanceof EgressBlockedError)) throw err;
    logger.warn({ userId: req.user?.userId, host: err.host, reason: err.reason }, 'Refused a store URL');
    res.status(400).json({ error: NOT_ALLOWED });
    return true;
  }
}

/** An item's stores as its owner sees them: what is wrong with each, and affiliate links. */
function ownerStores(trackerId: number) {
  const tracker = getTrackerById(trackerId);
  if (!tracker) return []; // deleted meanwhile, and its stores with it
  return affiliateUrlOnObjects(getTrackerUrlsForTracker(trackerId).map(s => ({
    ...s,
    problem: storeProblem(s, tracker),
    // A changed link the patient browser hasn't read yet (db/link-change.ts).
    new_link_waiting: s.fetch_via === 'browser_box' && s.quiet_price === 0 && s.last_checked_at === null,
  })));
}

router.get('/', (req: Request, res: Response) => {
  const trackers = getAllTrackers(req.user!.userId);
  // Dashboard record-low chips (phase 1): additive computed field, not part
  // of the Tracker row shape (extension parity unaffected).
  const lowTiers = getRecentLowTiers(req.user!.userId);
  res.json(
    ownerViews(trackers).map(t => ({
      ...t,
      recent_low_tier: lowTiers.get(t.id) ?? null,
    })),
  );
});

router.get('/sparklines', (req: Request, res: Response) => {
  const data = getRecentPricesForAllTrackers(req.user!.userId, 10);
  res.json(data);
});

router.get('/stats', (req: Request, res: Response) => {
  const data = getTrackerStats(req.user!.userId, 10);
  res.json(data);
});

router.get('/overlap-counts', (req: Request, res: Response) => {
  const counts = getOverlapCountsForUser(req.user!.userId);
  res.json(counts);
});

// Fuzzy tracker search by name. Used by the NL-query OpenClaw skill to
// resolve a free-text reference ("the LG monitor") to a tracker_id.
// Declared BEFORE /:id so Express's pattern matcher doesn't capture
// "search" as the :id param.
router.get('/search', (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) {
    res.status(400).json({ error: 'Query parameter q is required' });
    return;
  }
  const limit = req.query.limit ? Math.min(Number(req.query.limit) || 5, 20) : 5;
  const results = searchTrackersByName(req.user!.userId, q, limit);
  res.json({ query: q, results });
});

/**
 * Share-target dedup (phase 2): does the current user already track this
 * URL? Uses the server's canonical normalizeTrackerUrl — the single source
 * of truth — so the client never needs its own normalization mirror.
 */
router.get('/match', (req: Request, res: Response) => {
  const url = String(req.query.url ?? '').trim();
  if (!url) {
    res.status(400).json({ error: 'Query parameter url is required' });
    return;
  }
  const normalized = normalizeTrackerUrl(url);
  res.json({
    tracker_id: normalized
      ? getTrackerIdByNormalizedUrl(normalized, req.user!.userId)
      : null,
  });
});

router.post('/', asyncRoute(async (req: Request, res: Response) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (await urlRefused(req, res, parsed.data.url)) return;
  const userId = req.user!.userId;
  const tracker = createTracker({ ...parsed.data, user_id: userId });

  // The Add Tracker preview already read this page: record that read as the
  // tracker's first observation, through the same code a scheduled check
  // runs (price history, seller state, alerts and their cooldown), so the
  // tracker page shows the price right away instead of "--". A price already
  // at the target alerts, but after the reply: a slow receiver (each channel
  // may take up to 30 s) must not make the create look failed for a tracker
  // that exists.
  //
  // Called directly, not through enqueueSellerCheck: between createTracker
  // and checkTrackerUrl's last_checked_at write the only awaits are resolved
  // promises (the injected outcome), so a scheduler tick (a timer) cannot
  // run in between and start a second read of this new seller; after that
  // write the seller is not due.
  const outcome = takePreview(
    userId, canonicalSellerUrl(parsed.data.url), parsed.data.css_selector, undefined, parsed.data.condition);
  const primary = outcome && getTrackerUrlsForTracker(tracker.id).find(u => u.position === 0);
  if (outcome && primary && primary.status !== 'blocked') {
    await recordPreviewOnNewSeller(userId, tracker.id, primary, outcome);
  }
  res.status(201).json(ownerView(getTrackerById(tracker.id, userId) ?? tracker));
}));

/**
 * Record the preview as a new seller's first observation. checkTrackerUrl
 * turns its own errors into a failed check, so its result is read from
 * what it left behind:
 * - a clean check: logged as recorded (its availability changed: the
 *   reading reached the seller);
 * - an AI-read price, held by the AI gate: a healthy check that stores
 *   nothing, by design; logged as info, and the seller is put back to
 *   just-created (below) so it is read on the next tick;
 * - the observation written (the seller's price or availability), then a
 *   later step failed (the seller aggregates, say; alerts are sent after
 *   the reply, and log their own failures): the observation is real and stays,
 *   as does the failed check, exactly as a scheduled check would leave it;
 *   re-reading at once would store the price twice and could re-send an
 *   alert whose cooldown row was the part that failed;
 * - nothing written (the price insert failed, say): that is not a failed
 *   check of the store, so the seller goes back to just-created (due on
 *   the next tick, no error shown), and a price row that landed before
 *   the seller write failed is deleted.
 * The tracker exists in every case, so nothing here may fail the create.
 * A store whose link was changed starts the same way, from the check its
 * owner confirmed; it may have readings from before (db/link-change.ts).
 */
async function recordPreviewOnNewSeller(
  userId: number,
  trackerId: number,
  fresh: TrackerUrl,
  outcome: ScrapeOutcome,
): Promise<void> {
  const ids = { userId, trackerId, trackerUrlId: fresh.id };
  const lastRowBefore = newestPriceRowId();
  let thrown: unknown = null;
  try {
    await checkTrackerUrl(fresh.id, false, async () => outcome, { alertsInBackground: true });
  } catch (err) {
    thrown = err;
  }
  const thrownMsg = thrown === null ? {} : { err: thrown instanceof Error ? thrown.message : String(thrown) };
  try {
    const after = getTrackerUrlById(fresh.id);
    if (!after) {
      logger.warn({ ...ids, ...thrownMsg }, 'New tracker seller gone before its preview price was recorded');
      return;
    }
    // A new seller's availability is 'unknown'; a priced or out-of-stock
    // read changes it in the same write as the price and the healthy state.
    // (A price row alone is not enough: if that seller write failed, the
    // seller never got the price.)
    const written = after.availability !== fresh.availability;
    const healthy = thrown === null && after.last_checked_at !== null && after.consecutive_failures === 0
      && after.last_error === null && after.status === fresh.status;
    if (healthy && written) {
      logger.info(ids, 'New tracker recorded the price its preview read');
      return;
    }
    // An AI-read price on a seller with no deterministic one (a new seller
    // never has one) is held by checkTrackerUrl's AI gate: a healthy check
    // that stores nothing, by design. Not a failure (logged as info), but
    // the seller is put back like one, so its first scheduled check reads
    // the page on the next tick instead of a full interval later. (That
    // check can't use AI either, so it costs no model call.)
    const aiHeld = healthy && 'strategy' in outcome && outcome.strategy === AI_FALLBACK_SOURCE;
    if (written) {
      logger.warn(
        { ...ids, ...thrownMsg, checkError: after.last_error },
        'New tracker recorded its preview price, but the check failed after',
      );
      return;
    }
    updateTrackerUrl(fresh.id, {
      last_checked_at: fresh.last_checked_at,
      last_error: fresh.last_error,
      consecutive_failures: fresh.consecutive_failures,
      failure_kind: fresh.failure_kind,
      status: fresh.status,
      dormant_step: fresh.dormant_step,
      next_retry_at: fresh.next_retry_at,
    });
    // The price row can land before the seller write fails: drop it, so the
    // seller starts with the history it had (none, when brand new).
    const strayRows = deletePriceHistoryForTrackerUrl(fresh.id, trackerId, lastRowBefore);
    refreshTrackerAggregates(trackerId);
    if (aiHeld) {
      logger.info({ ...ids, strayRows }, 'New tracker checked its preview; the AI-read price was not stored, so the first scheduled check reads the page');
      return;
    }
    logger.warn(
      { ...ids, ...thrownMsg, checkError: after.last_error, strayRows },
      'Could not record the preview price on a new tracker; the first scheduled check will',
    );
  } catch (err) {
    logger.error(
      { ...ids, ...thrownMsg, restoreErr: err instanceof Error ? err.message : String(err) },
      'Could not settle a new tracker after recording its preview; the tracker was created',
    );
  }
}

router.get('/:id', (req: Request, res: Response) => {
  const tracker = getTrackerById(Number(req.params.id), req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  res.json(ownerView(tracker));
});

/**
 * Price-context stats for the tracker detail page (deal-intelligence phase 1):
 * windowed min/median/max over daily lows, a suggested threshold, threshold
 * staleness, and how the current price compares with the last 90 days. All
 * of it, like the advice, counts the present sellers that count for the item
 * (db/counting.ts): so does the price shown, and so does the target.
 * Computed on demand — a tracker's history is a few
 * hundred daily rows at most.
 */
router.get('/:id/stats', (req: Request, res: Response) => {
  const tracker = getTrackerById(Number(req.params.id), req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  const now = Date.now();
  const dailyMins = getDailyLows([tracker.id]).get(tracker.id)!;
  const stats = computePriceStats(dailyMins, now);
  const usual = usualPriceOf(dailyMins, now);
  // The advice's own 90 days, so the middle price here is its "usual" one.
  const w90 = computePriceStats(dailyMins.filter(d => d.date >= adviceWindowStart(now)), now).all;
  // Neither a suggestion nor a comparison for a price we give no advice on
  // (out of stock, paused, failing, bought).
  const price = getAdvice([tracker.id], now).get(tracker.id) ? tracker.last_price : null;
  res.json({
    span_days: stats.spanDays,
    windows: {
      w30: stats.w30,
      w90,
      w365: stats.w365,
      all: stats.all,
    },
    suggested_threshold: suggestThreshold(stats, price, usual, tracker.threshold_price),
    threshold_staleness: thresholdStaleness(tracker.threshold_price, stats, usual),
    // A page opened before days_compared_90d replaced this reads it once more:
    // null keeps its line hidden, where a missing field said "NaN%".
    // TODO(debt): drop it in a later release (tasks/todo.md).
    current_percentile_90d: null,
    days_compared_90d: price !== null ? compareDays(price, dailyMins, now) : null,
    low_alert_mode: tracker.low_alert_mode,
    alert_rules: alertRulesView(tracker.id, usual),
    strength_limits: getStrengthLimits(req.user!.userId),
  });
});

router.get('/:id/public-slug', (req: Request, res: Response) => {
  const tracker = getTrackerById(Number(req.params.id), req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'No public page' });
    return;
  }
  const slug = getSlugForTracker(tracker.id, tracker.normalized_url);
  if (!slug) {
    res.status(404).json({ error: 'No public page' });
    return;
  }
  res.json({ slug });
});

/**
 * The answer to a PUT that sends `url`. What gets checked is the tracker's
 * sellers (tracker_urls), so a new link is a seller: changing trackers.url
 * here would show the new link while the old one kept being checked.
 */
export const PUT_URL_REFUSED = {
  error: "A tracker's link can't be changed here. Add the new link as a seller with POST /api/trackers/:id/urls, "
    + 'then remove the old one with DELETE /api/trackers/:id/urls/:urlId.',
  code: 'url_not_editable',
} as const;

router.put('/:id', asyncRoute(async (req: Request, res: Response) => {
  if (req.body && typeof req.body === 'object' && 'url' in req.body) {
    res.status(400).json(PUT_URL_REFUSED);
    return;
  }
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  // is_wishlisted and buy_armed come in as booleans from the client but are
  // stored as 0/1 in SQLite; coerce at the boundary so the rest of the data
  // shape passes through to updateTracker unchanged.
  // buy_quantity is a plain number (min 1 enforced by zod) — no coercion needed.
  const { is_wishlisted, buy_armed, count_all_conditions, below_usual_pct, any_drop, ...rest } = parsed.data;
  const data: Record<string, unknown> = { ...rest };
  if (is_wishlisted !== undefined) data.is_wishlisted = is_wishlisted ? 1 : 0;
  if (buy_armed !== undefined) data.buy_armed = buy_armed ? 1 : 0;
  let tracker = updateTracker(Number(req.params.id), data, req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  // After the rest: a target changed in the same request clears what was
  // already seen, and this then sets it.
  if (count_all_conditions !== undefined) {
    setCountAllConditions(tracker.id, Boolean(count_all_conditions));
    tracker = getTrackerById(tracker.id, req.user!.userId) ?? tracker;
  }
  // Last: a rule starts from the price the item has after the rest.
  if (below_usual_pct !== undefined || any_drop !== undefined) {
    setAlertRules(tracker.id, { below_usual_pct, ...(any_drop === undefined ? {} : { any_drop: Boolean(any_drop) }) });
    tracker = getTrackerById(tracker.id, req.user!.userId) ?? tracker;
  }
  // On explicit disarm, cancel any open (armed/approved) intent so the /buy
  // link stops working immediately — don't wait for the 24-h expiry sweep.
  if (parsed.data.buy_armed === false) {
    cancelOpenIntentsForTracker(Number(req.params.id));
  }
  res.json(ownerView(tracker));
}));

router.delete('/:id', (req: Request, res: Response) => {
  const deleted = deleteTracker(Number(req.params.id), req.user!.userId);
  if (!deleted) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  res.status(204).send();
});

// The owner's own tags. Both answer with the item's tags as they now are, and
// both take the tag in the body: one like ".." can't be part of an address.
const tagIn = (req: Request): string => {
  const { tag } = (req.body ?? {}) as { tag?: unknown };
  return typeof tag === 'string' ? tag : '';
};

router.post('/:id/tags', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const userId = req.user!.userId;
  if (!getTrackerById(id, userId)) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  const refused = addTag(id, userId, tagIn(req));
  if (refused) {
    res.status(400).json({ error: refused });
    return;
  }
  res.json({ tags: tagsOf([id]).get(id) ?? [] });
});

router.delete('/:id/tags', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!getTrackerById(id, req.user!.userId)) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  removeTag(id, tagIn(req));
  res.json({ tags: tagsOf([id]).get(id) ?? [] });
});

// Trigger immediate check
router.post('/:id/check', asyncRoute(async (req: Request, res: Response) => {
  const tracker = getTrackerById(Number(req.params.id), req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  try {
    // How it went at each store: a check can fail, be put off (Shopify's
    // limit) or only be asked for (the patient browser), and the page must
    // not say more.
    const store_checks = await checkTracker(tracker.id);
    const updated = getTrackerById(tracker.id, req.user!.userId);
    if (!updated) {
      res.status(404).json({ error: 'Tracker not found' });
      return;
    }
    res.json({ ...ownerView(updated), store_checks });
  } catch (err) {
    // A scrape that fails is not an error here (store_checks says so); this
    // is the check itself breaking. The detail
    // goes to the log, never to the client.
    logger.error({ err, trackerId: tracker.id, userId: req.user!.userId }, 'Manual check failed');
    res.status(500).json({ error: 'Something went wrong running the check. Please try again.' });
  }
}));

router.get('/:id/overlap', (req: Request, res: Response) => {
  const overlap = getOverlapForTracker(Number(req.params.id), req.user!.userId);
  if (overlap === null) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  res.json(overlap);
});

// --- Seller URLs (tracker_urls) ---

const addUrlSchema = z.object({
  url: z.string().url(),
  condition: z.enum(CONDITION_VALUES).default('new'),
});

const updateUrlConditionSchema = z.object({
  condition: z.enum(CONDITION_VALUES),
});

// List sellers for a tracker
router.get('/:id/urls', (req: Request, res: Response) => {
  const tracker = getTrackerById(Number(req.params.id), req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  res.json(ownerStores(tracker.id));
});

// Add a seller URL to a tracker
router.post('/:id/urls', asyncRoute(async (req: Request, res: Response) => {
  const tracker = getTrackerById(Number(req.params.id), req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  const parsed = addUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  if (await urlRefused(req, res, parsed.data.url)) return;
  const newSeller = addTrackerUrl(tracker.id, parsed.data.url, parsed.data.condition);

  // Scrape immediately so the user sees a price right away instead of
  // waiting for the next cron tick. manual=true puts it ahead of the
  // scheduled ones; as the store's first check it counts if it fails.
  // Through the scrape queue, like every other check, so a tick during this
  // request can't start a second scrape of the same seller. Its alerts go
  // out after the reply: a slow receiver must not hold the request.
  try {
    await enqueueSellerCheck(newSeller.id, true, { alertsInBackground: true, counts: true });
  } catch (err) {
    // Don't fail the request — the seller is created, just unpopulated.
    // The scheduler will pick it up.
    logger.warn(
      { trackerId: tracker.id, trackerUrlId: newSeller.id, err: err instanceof Error ? err.message : String(err) },
      'Immediate check of a new seller failed',
    );
  }

  res.status(201).json(ownerStores(tracker.id));
}));

// Update a seller URL's condition (new/warehouse/refurb/open_box)
router.patch('/:id/urls/:urlId', (req: Request, res: Response) => {
  const parsed = updateUrlConditionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const ok = relabelStore(
    Number(req.params.urlId),
    Number(req.params.id),
    req.user!.userId,
    parsed.data.condition,
  );
  if (!ok) {
    // Either the tracker doesn't belong to this user, or the URL doesn't
    // belong to that tracker. Return 404 either way — same pattern as
    // the existing tracker URL CRUD: never leak existence of cross-user
    // resources.
    res.status(404).json({ error: 'Tracker URL not found' });
    return;
  }
  res.status(204).send();
});

// Delete a seller URL from a tracker
router.delete('/:id/urls/:urlId', (req: Request, res: Response) => {
  const tracker = getTrackerById(Number(req.params.id), req.user!.userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return;
  }
  const result = removeStore(Number(req.params.urlId), tracker.id);
  if (result.notFound) {
    // Not a seller of this tracker: 404, as for a seller that doesn't
    // exist, so another user's seller ids aren't revealed.
    res.status(404).json({ error: 'Tracker URL not found' });
    return;
  }
  if (!result.deleted) {
    res.status(400).json({ error: result.error || 'Could not delete seller' });
    return;
  }
  res.json(ownerStores(tracker.id));
});

// Test scrape without saving
router.post('/test-scrape', asyncRoute(async (req: Request, res: Response) => {
  const { url, css_selector } = req.body;
  if (typeof url !== 'string' || !url) {
    res.status(400).json({ error: 'URL is required' });
    return;
  }
  if (css_selector != null && typeof css_selector !== 'string') {
    res.status(400).json({ error: 'css_selector must be a string' });
    return;
  }
  // Which offer to read on a page that sells the product in several
  // conditions; new when absent (an older client).
  const wanted = z.enum(CONDITION_VALUES).default('new').safeParse(req.body.condition);
  if (!wanted.success) {
    res.status(400).json({ error: 'condition is not one we know' });
    return;
  }
  const condition = wanted.data;
  // Read the page the tracker will check: Amazon links are stored in their
  // canonical /dp/<ASIN> form (createTracker), and a query such as a seller
  // id can show a different offer than the tracker will see.
  const target = canonicalSellerUrl(url);
  // The patient browser reads this store once the tracker is saved. Loading
  // it from the server would only hit the block the box exists to avoid.
  if (boxReadsUrl(target, req.user?.role)) {
    logger.info({ userId: req.user?.userId, host: hostOf(target) }, 'Test scrape skipped: the patient browser reads this host');
    res.json({ browserBox: true });
    return;
  }
  try {
    await previewTurn(target, req.user!.userId);
  } catch (err) {
    if (!(err instanceof TooManyPreviewsError)) throw err;
    res.status(429).json({ error: 'You already have a few links waiting to be read. Try again in a few seconds.' });
    return;
  }
  try {
    const read = await extractPrice(target, css_selector, { condition, policy: policyForRole(req.user?.role) });
    // The price is in its store's currency (the page read: where a CSS-selector
    // load landed, readOnUrl), as stored on a check.
    const result = 'price' in read ? { ...read, currency: currencyFor(read.readOnUrl || read.finalUrl || target) } : read;
    // Keyed on the page actually read, as is the lookup on create.
    rememberPreview(req.user!.userId, target, css_selector, result, undefined, condition);
    const { picture: _forTheServer, ...shown } = result;
    res.json(shown);
  } catch (err) {
    // A later preview that failed replaces an earlier good one.
    forgetPreview(req.user!.userId, target, css_selector, condition);
    sendUnread(req, res, target, err, 'Test scrape failed');
  }
}));

/** Answer that a page the user asked for couldn't be read, and why. */
function sendUnread(req: Request, res: Response, target: string, err: unknown, logged: string): void {
  // The shared Shopify pool is backing off: not "this store blocks us",
  // just "try again after <time>". Its message is already plain; the
  // client shows the embedded instant (also sent as retry_at) in the
  // viewer's local time.
  if (err instanceof ShopifyThrottledError) {
    res.status(422).json({ error: err.message, kind: 'shopify_limited', retry_at: err.retryAt });
    return;
  }
  // The form shows `error` as-is, so send a plain message by kind ("this
  // store blocks automatic checks", "page not found", ...) and keep the raw
  // error (status, URL) in the log only.
  const kind = classifyFailure(err);
  let host = '';
  try { host = new URL(target).hostname; } catch { host = ''; }
  logger.warn(
    {
      userId: req.user?.userId,
      host,
      kind,
      err: err instanceof Error ? err.message : String(err),
      ...(kind === 'internal' && err instanceof Error ? { stack: err.stack } : {}),
      ...(err instanceof EgressBlockedError ? { reason: err.reason } : {}),
    },
    logged,
  );
  res.status(422).json({ error: plainFailureMessage(kind), kind });
}

// --- Changing a store's link (db/link-change.ts) ---

const linkSchema = z.object({
  url: z.string().trim().url(),
  condition: z.enum(CONDITION_VALUES),
});

/** What the page showed its user, to compare with the server's own reading. Never saved. */
const confirmLinkSchema = linkSchema.extend({
  seen: z.object({
    name: z.string().nullable(),
    price: z.number().nullable(),
    currency: z.string(),
    url: z.string(),
  }).nullable(),
});

interface LinkRequest extends LinkCheckKey {
  tracker: Tracker;
  /** The patient browser reads this store, so the server doesn't. */
  box: boolean;
}

const sendRefusal = (res: Response, refusal: LinkRefusal): void => { res.status(409).json(refusal); };

/** The item, store and link a request is about, or null once it has been refused. */
async function linkRequest(req: Request, res: Response, link: z.infer<typeof linkSchema>): Promise<LinkRequest | null> {
  const userId = req.user!.userId;
  const tracker = getTrackerById(Number(req.params.id), userId);
  if (!tracker) {
    res.status(404).json({ error: 'Tracker not found' });
    return null;
  }
  if (await urlRefused(req, res, link.url)) return null;
  const trackerUrlId = Number(req.params.urlId);
  const url = canonicalSellerUrl(link.url);
  const box = boxReadsUrl(url, req.user?.role);
  // What the address alone settles, before the page is loaded.
  const early = checkLink(tracker, trackerUrlId, { url, condition: link.condition, read: box ? 'box' : 'unread' });
  if (isRefusal(early)) {
    sendRefusal(res, early);
    return null;
  }
  // The scheduler never checks these, so the new link could give no price.
  if (!box && isBlockedRetailerHost(url)) {
    res.status(422).json({ error: plainFailureMessage('blocked'), kind: 'blocked' });
    return null;
  }
  return { userId, trackerId: tracker.id, trackerUrlId, url, selector: tracker.css_selector, condition: link.condition, tracker, box };
}

/** Read the new link's page, as the checks of it will. Null once the failure has been answered. */
async function readNewLink(req: Request, res: Response, link: LinkRequest): Promise<ScrapeOutcome | null> {
  noteLoad(link.url);
  try {
    return await extractPrice(link.url, link.selector, { condition: link.condition, policy: policyForRole(req.user?.role) });
  } catch (err) {
    forgetLinkCheck(link);
    sendUnread(req, res, link.url, err, 'Could not read a new link');
    return null;
  }
}

/** Keep what was read (at `at`) for the confirm, and say what its owner needs to know. */
function holdForConfirm(link: LinkRequest, outcome: ScrapeOutcome, at: number = Date.now()): LinkCheck | LinkRefusal {
  // Read again: the page load took a while.
  const tracker = getTrackerById(link.trackerId, link.userId) ?? link.tracker;
  const check = checkLink(tracker, link.trackerUrlId, { ...link, read: outcome });
  if (!isRefusal(check)) rememberLinkCheck(link, outcome, at);
  return check;
}

// Check a new link for a store. Changes nothing: a failure leaves the store as it was.
router.post('/:id/urls/:urlId/link/check', asyncRoute(async (req: Request, res: Response) => {
  const parsed = linkSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const link = await linkRequest(req, res, parsed.data);
  if (!link) return;
  let check: LinkCheck | LinkRefusal;
  if (link.box) {
    check = checkLink(link.tracker, link.trackerUrlId, { ...link, read: 'box' });
  } else {
    const outcome = await readNewLink(req, res, link);
    if (!outcome) return;
    check = holdForConfirm(link, outcome);
  }
  if (isRefusal(check)) sendRefusal(res, check);
  else res.json(check);
}));

/**
 * Change a store's link: the owner has seen both pages and says it is the
 * same product. What is saved is the server's own reading. If it is gone (a
 * restart, more than 10 minutes), the page is read again; if that isn't what
 * the owner saw, nothing changes and they are asked again.
 */
router.post('/:id/urls/:urlId/link', asyncRoute(async (req: Request, res: Response) => {
  const parsed = confirmLinkSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const link = await linkRequest(req, res, parsed.data);
  if (!link) return;

  let read: ScrapeOutcome | 'box' = 'box';
  let readAt: number | undefined;
  if (!link.box) {
    const held = takeLinkCheck(link);
    readAt = held?.at;
    const outcome = held?.outcome ?? await readNewLink(req, res, link);
    if (!outcome) return;
    read = outcome;
  }
  if (!sawThis(parsed.data.seen, read === 'box' ? null : readingOf(read, link.url))) {
    const check = read === 'box' ? checkLink(link.tracker, link.trackerUrlId, { ...link, read }) : holdForConfirm(link, read, readAt);
    if (isRefusal(check)) sendRefusal(res, check);
    else res.json({ changed: false, check });
    return;
  }

  const changed = changeLink(link.trackerId, link.userId, link.trackerUrlId, { url: link.url, condition: link.condition, read });
  if (isRefusal(changed)) {
    sendRefusal(res, changed);
    return;
  }
  const { store, added } = changed;
  if (read === 'box') {
    try {
      await enqueueSellerCheck(store.id, true, { alertsInBackground: true, counts: true });
    } catch (err) {
      // The link is there; the scheduler will ask for its check.
      logger.warn(
        { trackerId: link.trackerId, trackerUrlId: store.id, err: err instanceof Error ? err.message : String(err) },
        'Asking for the first check of a new link failed',
      );
    }
  } else {
    // Nothing is awaited since the change, so no scheduled check can start first.
    await recordPreviewOnNewSeller(link.userId, link.trackerId, store, read);
  }
  res.json({ changed: true, added, stores: ownerStores(link.trackerId) });
}));

export default router;
