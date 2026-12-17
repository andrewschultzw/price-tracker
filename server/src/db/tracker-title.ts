import { getDb } from './connection.js';
import { isPlaceholderName, usableScrapedTitle } from '../lib/placeholder-name.js';
import { logger } from '../logger.js';

/**
 * Give a placeholder-named tracker (and its public page) the real product
 * title a scrape just read. Called after a successful primary-seller scrape.
 *
 * Narrow on purpose:
 * - a tracker's name changes only when it still IS a placeholder (compared
 *   again inside the UPDATE, so a rename that lands between the read and the
 *   write wins);
 * - a public page is found by the key of the page this scrape actually
 *   fetched (`pageKey`, the normalized final URL), never by the tracker's
 *   possibly stale stored key, so the title can only land on the page it came
 *   from;
 * - a page's display name changes only when it is a placeholder too.
 * The page's slug is left alone: its URL stays stable. Returns what changed,
 * for the caller's log and for tests.
 */
export function adoptScrapedTitle(
  tracker: { id: number; name: string },
  pageKey: string | null | undefined,
  rawTitle: string | null | undefined,
): { renamedTracker: boolean; renamedPage: boolean } {
  const none = { renamedTracker: false, renamedPage: false };
  const title = usableScrapedTitle(rawTitle);
  if (!title) return none;

  const db = getDb();
  return db.transaction(() => {
    let renamedTracker = false;
    if (isPlaceholderName(tracker.name)) {
      renamedTracker = db.prepare(
        `UPDATE trackers SET name = ?, updated_at = datetime('now') WHERE id = ? AND name = ?`,
      ).run(title, tracker.id, tracker.name).changes > 0;
    }

    let renamedPage = false;
    if (pageKey) {
      const pages = db.prepare(
        `SELECT slug, display_name FROM public_product_slugs WHERE normalized_url = ?`,
      ).all(pageKey) as Array<{ slug: string; display_name: string }>;
      for (const page of pages) {
        if (!isPlaceholderName(page.display_name)) continue;
        const changed = db.prepare(
          `UPDATE public_product_slugs SET display_name = ? WHERE slug = ? AND display_name = ?`,
        ).run(title, page.slug, page.display_name).changes > 0;
        renamedPage = renamedPage || changed;
      }
    }

    if (renamedTracker || renamedPage) {
      logger.info({ trackerId: tracker.id, renamedTracker, renamedPage }, 'Replaced a placeholder product name with the page title');
    }
    return { renamedTracker, renamedPage };
  })();
}
