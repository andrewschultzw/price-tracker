import { getDb } from './connection.js';
import { isPlaceholderName, usableScrapedTitle } from '../lib/placeholder-name.js';
import { titledSlug } from '../lib/public-name.js';
import { logger } from '../logger.js';
import { slugRedirectKey } from '../crypto/settings-crypto.js';

/**
 * Use the product title a scrape just read. Called after a successful
 * primary-seller scrape.
 *
 * - The product's public page(s) get it as product_title: the only name a
 *   public surface shows (never a user's tracker name). A page is found by
 *   the key of the page this scrape actually fetched (`pageKey`, the
 *   normalized final URL), directly or through the tracker it is bound to,
 *   never by the tracker's possibly stale stored key, so the title can only
 *   land on the page it came from. A changed title replaces the old one.
 * - A page's FIRST title also renames its slug, once, from the key-only
 *   slug to "<title words>-<hash>". The old slug, and any older ones that
 *   pointed at it, redirect to the new one.
 * - The tracker's own name changes only when it still IS a made-up
 *   placeholder ("Amazon Product B0..."), compared again inside the UPDATE
 *   so a rename that lands between the read and the write wins. A name the
 *   user typed is theirs and is never touched.
 * Returns what changed, for the caller's log and for tests.
 */
export function adoptScrapedTitle(
  tracker: { id: number; name: string },
  pageKey: string | null | undefined,
  rawTitle: string | null | undefined,
): { renamedTracker: boolean; titledPages: number; renamedSlugs: number } {
  const none = { renamedTracker: false, titledPages: 0, renamedSlugs: 0 };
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

    let titledPages = 0;
    let renamedSlugs = 0;
    if (pageKey) {
      const pages = db.prepare(
        `SELECT pps.slug, pps.normalized_url, pps.product_title
           FROM public_product_slugs pps
          WHERE pps.normalized_url = ?
             OR pps.tracker_id IN (SELECT id FROM trackers WHERE normalized_url = ?)`,
      ).all(pageKey, pageKey) as Array<{ slug: string; normalized_url: string; product_title: string | null }>;
      for (const page of pages) {
        // TODO(debt): any differing read replaces the title, so two read paths can flip it (tasks/todo.md).
        if (page.product_title === title) continue;
        db.prepare('UPDATE public_product_slugs SET product_title = ? WHERE slug = ?').run(title, page.slug);
        titledPages++;
        if (page.product_title === null && renamePageSlug(page.slug, title, page.normalized_url)) renamedSlugs++;
      }
    }

    if (renamedTracker || titledPages > 0) {
      logger.info({ trackerId: tracker.id, renamedTracker, titledPages, renamedSlugs }, 'Used the scraped page title as the product name');
    }
    return { renamedTracker, titledPages, renamedSlugs };
  })();
}

type PageRow = { slug: string; normalized_url: string; product_title: string | null; tracker_id: number | null };

/**
 * Move the public page(s) bound to a tracker onto the tracker's new key,
 * after a scrape resolved its URL to another one (a short link to the full
 * product URL). If another page already owns the new key, the two are one
 * product: the bound page folds into that page instead (foldPageInto).
 * Call inside the transaction that re-keys the tracker. Returns how many
 * pages were folded, for the caller's log and for tests.
 */
export function movePagesToKey(trackerId: number, key: string): number {
  const db = getDb();
  const bound = db.prepare(
    'SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs WHERE tracker_id = ? AND normalized_url <> ?',
  ).all(trackerId, key) as PageRow[];
  const owner = db.prepare(
    'SELECT slug, normalized_url, product_title, tracker_id FROM public_product_slugs WHERE normalized_url = ?',
  );
  let folded = 0;
  for (const page of bound) {
    const winner = owner.get(key) as PageRow | undefined;
    if (!winner) {
      db.prepare('UPDATE public_product_slugs SET normalized_url = ? WHERE slug = ?').run(key, page.slug);
      continue;
    }
    foldPageInto(page, winner, trackerId);
    folded++;
  }
  return folded;
}

/**
 * Fold a duplicate page into the page that owns its product's key: the
 * duplicate is deleted and its slug, and every old slug that pointed at it,
 * redirect to the winner. The winner keeps its own title; an untitled winner
 * takes the duplicate's title and moves to a title slug, as a first scraped
 * title would. A winner whose tracker is gone adopts this one.
 */
function foldPageInto(page: PageRow, winner: PageRow, trackerId: number): void {
  const db = getDb();
  db.prepare('DELETE FROM public_product_slugs WHERE slug = ?').run(page.slug);
  db.prepare('UPDATE public_product_slug_redirects SET slug = ? WHERE slug = ?').run(winner.slug, page.slug);
  db.prepare('INSERT OR REPLACE INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, ?)')
    .run(slugRedirectKey(page.slug), winner.slug, Date.now());
  if (winner.tracker_id === null) {
    db.prepare('UPDATE public_product_slugs SET tracker_id = ? WHERE slug = ? AND tracker_id IS NULL').run(trackerId, winner.slug);
  }
  const tookTitle = winner.product_title === null && page.product_title !== null;
  if (tookTitle) {
    db.prepare('UPDATE public_product_slugs SET product_title = ? WHERE slug = ?').run(page.product_title, winner.slug);
    renamePageSlug(winner.slug, page.product_title!, winner.normalized_url);
  }
  logger.info({ trackerId, tookTitle }, 'Folded a duplicate public page into the page for its product');
}

/** Move a page to its title slug, leaving a redirect from the old one. */
function renamePageSlug(oldSlug: string, title: string, productKey: string): boolean {
  const db = getDb();
  const taken = db.prepare(
    `SELECT 1 FROM public_product_slugs WHERE slug = ?
     UNION ALL SELECT 1 FROM public_product_slug_redirects WHERE old_slug = ?`,
  );
  // A longer hash only if another page (or an old slug) already holds it.
  for (let extra = 0; extra <= 12; extra += 4) {
    const slug = titledSlug(title, productKey, extra);
    if (slug === oldSlug) return false;
    if (taken.get(slug, slugRedirectKey(slug))) continue;
    db.prepare('UPDATE public_product_slugs SET slug = ? WHERE slug = ?').run(slug, oldSlug);
    db.prepare('UPDATE public_product_slug_redirects SET slug = ? WHERE slug = ?').run(slug, oldSlug);
    // OR REPLACE: the page moving off oldSlug owns it, so an older redirect
    // from the same slug (data from before createSlugForUrl skipped old
    // slugs) now points here.
    db.prepare('INSERT OR REPLACE INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, ?)')
      .run(slugRedirectKey(oldSlug), slug, Date.now());
    return true;
  }
  logger.warn({ productKeyLength: productKey.length }, 'No free title slug for a public page; it keeps its key-only slug');
  return false;
}
