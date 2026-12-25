import {
  deletePriceHistoryForTrackerUrl, getTrackerUrlById, newestPriceRowId, refreshTrackerAggregates, updateTrackerUrl, type TrackerUrl,
} from '../db/queries.js';
import { logger } from '../logger.js';
import { AI_FALLBACK_SOURCE } from '../scraper/ai-fallback.js';
import type { ScrapeOutcome } from '../scraper/extractor.js';
import { checkTrackerUrl } from './cron.js';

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
export async function recordPreviewOnNewSeller(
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
