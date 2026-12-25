import { getDb } from './connection.js';
import { isPlaceholderName, usableScrapedTitle } from '../lib/placeholder-name.js';
import { titledSlug } from '../lib/public-name.js';
import { logger } from '../logger.js';
import { noteGivenName } from './app-adds.js';
import { quietName } from '../lib/quiet-name.js';
import { isPrivateItemId } from './private-items.js';
import { slugRedirectKey } from '../crypto/settings-crypto.js';

/**
 * Use the product title a scrape just read. Called after a successful
 * primary-seller scrape.
 *
 * - The product's public page(s) get it as product_title: the only name a
 *   public surface shows (never a user's tracker name). A page is found by
 *   the key of the page this scrape actually fetched (`pageKey`, the
 *   normalized final URL), never by the tracker's possibly stale stored
 *   key or by the tracker it is bound to, so the title can only land on the
 *   page for the product it came from. (A re-key leaves no page bound to
 *   its tracker on another key: movePagesToKey.) A changed title replaces
 *   the old one.
 * - A page's FIRST title also renames its slug, once, from the key-only
 *   slug to "<title words>-<hash>". The old slug, and any older ones that
 *   pointed at it, redirect to the new one.
 * - The tracker's own name changes only when it still IS a made-up
 *   placeholder ("Amazon Product B0..."), compared again inside the UPDATE
 *   so a rename that lands between the read and the write wins. A name the
 *   user typed is theirs and is never touched.
 * - A private item's scrape names only the item, never a page
 *   (db/private-items.ts), and without mentions or markup: its link may be
 *   anyone's, and the name goes into alerts (lib/quiet-name.ts).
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
    const isPrivate = isPrivateItemId(tracker.id);
    const name = isPrivate ? usableScrapedTitle(quietName(title)) : title;
    if (name && isPlaceholderName(tracker.name)) {
      renamedTracker = db.prepare(
        `UPDATE trackers SET name = ?, updated_at = datetime('now') WHERE id = ? AND name = ?`,
      ).run(name, tracker.id, tracker.name).changes > 0;
      if (renamedTracker && isPrivate) noteGivenName(tracker.id, name);
    }

    let titledPages = 0;
    let renamedSlugs = 0;
    if (pageKey && !isPrivate) {
      const pages = db.prepare(
        `SELECT slug, normalized_url, product_title FROM public_product_slugs WHERE normalized_url = ?`,
      ).all(pageKey) as Array<{ slug: string; normalized_url: string; product_title: string | null }>;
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
