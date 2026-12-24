/**
 * The changes a user makes to which stores count: the item's setting, and a
 * store's label. Each works the item's price out again at once, and makes sure
 * that nothing is sent for a price that was already on the page:
 *
 * - tracker_urls.quiet_price: the store's price when it started to count.
 *   Alerts for the store wait until its price goes below that, or goes above
 *   the target and comes back (scheduler/cron.ts quietAfter).
 * - trackers.rule_state: the two newer alert rules start over from the price
 *   the item has after the change (alert-rules.ts).
 * - projects.quiet_total: the same for a project the change brought to its
 *   target (projects/firer.ts).
 */
import { evaluateBasket } from '../projects/basket.js';
import { logger } from '../logger.js';
import { restartAlertRules } from './alert-rules.js';
import { getDb } from './connection.js';
import { storeCounts } from './counting.js';
import {
  deleteTrackerUrl, getActiveProjectIdsForTracker, getBasketMembersForProject, getProjectById, getTrackerById, getTrackerUrlsForTracker,
  refreshTrackerAggregates, setProjectQuietTotal, type TrackerUrlCondition,
} from './queries.js';

interface ProjectNow {
  eligible: boolean;
  /** Its total if that is within the target, else null. An item that is failing for now counts with its last price. */
  reached: number | null;
  quiet: number | null;
}

function projectsNow(trackerId: number): Map<number, ProjectNow> {
  return new Map(getActiveProjectIdsForTracker(trackerId).map(id => {
    const project = getProjectById(id)!;
    const members = getBasketMembersForProject(id);
    const ifWorking = evaluateBasket(project, members.map(m => ({ ...m, tracker_status: 'active' as const })));
    return [id, {
      eligible: evaluateBasket(project, members).eligible,
      reached: ifWorking.eligible ? ifWorking.total : null,
      quiet: project.quiet_total ?? null,
    }];
  }));
}

/**
 * Make a change to a tracker's price that isn't news. A project it brings to
 * its target stays quiet about that total; one that was quiet already goes by
 * its new total, or by none once it isn't at its target any more.
 */
export function keepProjectsQuiet(trackerId: number, change: () => void): void {
  const before = projectsNow(trackerId);
  change();
  for (const [projectId, { eligible, reached, quiet }] of projectsNow(trackerId)) {
    const was = before.get(projectId);
    if (was?.eligible === eligible && was.reached === reached) continue; // this change did nothing to it
    if (quiet !== null || !was?.eligible) setProjectQuietTotal(projectId, reached);
  }
}

/** Make a change to what counts, then settle the price and the quiet marks. */
export function changeWhatCounts(trackerId: number, change: () => { relabelled?: number }): void {
  const db = getDb();
  db.transaction(() => {
    const countedNow = () => {
      const tracker = getTrackerById(trackerId)!;
      return getTrackerUrlsForTracker(trackerId).filter(s => storeCounts(tracker, s));
    };
    const before = new Set(countedNow().map(s => s.id));
    keepProjectsQuiet(trackerId, () => {
      const { relabelled } = change();
      for (const s of countedNow()) {
        if (before.has(s.id) && s.id !== relabelled) continue;
        db.prepare('UPDATE tracker_urls SET quiet_price = last_price WHERE id = ?').run(s.id);
      }
      refreshTrackerAggregates(trackerId);
      restartAlertRules(trackerId);
    });
  })();
}

/** Turn "count refurbished, open-box and warehouse prices" on or off. The caller has checked whose tracker it is. */
export function setCountAllConditions(trackerId: number, on: boolean): void {
  const tracker = getTrackerById(trackerId);
  if (!tracker || (tracker.count_all_conditions === 1) === on) return;
  changeWhatCounts(trackerId, () => {
    getDb().prepare(`UPDATE trackers SET count_all_conditions = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(on ? 1 : 0, trackerId);
    return {};
  });
  logger.info({ trackerId, countAllConditions: on }, 'count_all_conditions_set');
}

/** Remove a store and work the item's price out again. */
export function removeStore(urlId: number, trackerId: number): ReturnType<typeof deleteTrackerUrl> {
  return getDb().transaction(() => {
    let result!: ReturnType<typeof deleteTrackerUrl>;
    keepProjectsQuiet(trackerId, () => {
      result = deleteTrackerUrl(urlId, trackerId);
      if (!result.deleted) return;
      refreshTrackerAggregates(trackerId);
      restartAlertRules(trackerId);
    });
    return result;
  })();
}

/**
 * Change a store's label. Relabelling the last new store turns the setting
 * on: the user is saying what the item is, and it would have no price at all.
 * False when the store isn't one of this user's tracker's.
 */
export function relabelStore(urlId: number, trackerId: number, userId: number, condition: TrackerUrlCondition): boolean {
  if (!getTrackerById(trackerId, userId)) return false;
  const store = getTrackerUrlsForTracker(trackerId).find(s => s.id === urlId);
  if (!store) return false;
  if (store.condition === condition) return true;
  changeWhatCounts(trackerId, () => {
    const db = getDb();
    // Another label may read another offer, so what was known about stock is
    // the old offer's: 'unknown' takes the next read as it is, and can't send
    // "back in stock" for an offer that never sold out.
    db.prepare(`
      UPDATE tracker_urls SET condition = ?, availability = 'unknown', availability_changed_at = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(condition, urlId);
    if (store.condition === 'new' && !getTrackerUrlsForTracker(trackerId).some(s => s.condition === 'new')) {
      db.prepare(`UPDATE trackers SET count_all_conditions = 1, updated_at = datetime('now') WHERE id = ?`).run(trackerId);
    }
    return { relabelled: urlId };
  });
  logger.info({ trackerId, trackerUrlId: urlId, from: store.condition, to: condition }, 'store_relabelled');
  return true;
}
