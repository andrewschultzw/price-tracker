import type Database from 'better-sqlite3';
import { getDb } from './connection.js';

/**
 * Private items: those another app added with an app key (trackers.app_key_id,
 * migration v53). The mark is set when the item is made and never changes, so
 * such an item is private for life.
 *
 * Whatever shows one user's items or prices to anyone else must read as if a
 * private item didn't exist: public pages, their prices and names, the
 * sitemap, Deals, "also tracked by", the community low and the app's savings
 * total. Every such query uses one of the conditions below, and
 * private-items.test.ts goes through all of them. The one exception is the
 * wishlist: its owner puts each item there.
 *
 * Its pages are only ever loaded from public addresses, also for an admin
 * (net/egress.ts, policyForItem).
 */

export function isPrivateItem(item: { app_key_id?: number | null }): boolean {
  return item.app_key_id != null;
}

/** False while an old database is being migrated: before v53 there is no mark, and so no private item. */
const marked = new WeakSet<Database.Database>();
function hasMark(): boolean {
  const db = getDb();
  if (marked.has(db)) return true;
  const found = !!db.prepare("SELECT 1 FROM pragma_table_info('trackers') WHERE name = 'app_key_id'").get();
  if (found) marked.add(db);
  return found;
}

/** SQL: the item in this row of `trackers` isn't private. True for no item at all (a LEFT JOIN). */
export const publicItemSql = (alias: string): string => (hasMark() ? `${alias}.app_key_id IS NULL` : '1');

/** SQL: a row that names its item in tracker_id (a price, a store, an alert) isn't a private item's. */
export const ofPublicItemSql = (alias: string): string =>
  (hasMark() ? `${alias}.tracker_id NOT IN (SELECT id FROM trackers WHERE app_key_id IS NOT NULL)` : '1');

export function isPrivateItemId(trackerId: number): boolean {
  return hasMark() && !!getDb().prepare('SELECT 1 FROM trackers WHERE id = ? AND app_key_id IS NOT NULL').get(trackerId);
}

/**
 * Every start: take public pages off private items. The triggers of v53 don't
 * let one get there, under an older build either, so this finds nothing; it is
 * for a database that lost them. A page that got there goes to the oldest
 * other item for its product, or is deleted with its old addresses: it may
 * have been made for the private item. An ordinary item's page is never read.
 */
export function takePagesOffPrivateItems(): { moved: number; deleted: number } {
  const db = getDb();
  // Partial test fixtures only: a real database has the table by now.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'public_product_slugs'").get()) return { moved: 0, deleted: 0 };
  const pages = db.prepare(`
    SELECT p.slug, (SELECT MIN(o.id) FROM trackers o WHERE o.normalized_url = p.normalized_url AND o.app_key_id IS NULL) AS other
      FROM trackers t JOIN public_product_slugs p ON p.tracker_id = t.id
     WHERE t.app_key_id IS NOT NULL
  `).all() as Array<{ slug: string; other: number | null }>;
  let moved = 0;
  for (const page of pages) {
    if (page.other !== null) {
      db.prepare('UPDATE public_product_slugs SET tracker_id = ? WHERE slug = ?').run(page.other, page.slug);
      moved++;
      continue;
    }
    db.prepare('DELETE FROM public_product_slug_redirects WHERE slug = ?').run(page.slug);
    db.prepare('DELETE FROM public_product_slugs WHERE slug = ?').run(page.slug);
  }
  return { moved, deleted: pages.length - moved };
}
