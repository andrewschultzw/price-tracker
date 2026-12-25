import { hashOf } from '../db/app-adds.js';
import { getDb } from '../db/connection.js';
import type { Tracker } from '../db/queries.js';

/**
 * Whether an item another app added is still as the app made it. Compared, not
 * tracked: an edit that was put back counts as none, and one made under an
 * older build counts too. When in doubt it is touched: then it stays.
 *
 * touched.test.ts goes through every field the owner can edit and every table
 * that points at an item: a new one has to be put in one of these lists.
 */

/** What the owner can edit, as an item starts out. The name, target and status are looked at below. */
export const AS_MADE = {
  check_interval_minutes: 360,
  css_selector: null,
  doorbuster_start_at: null,
  doorbuster_end_at: null,
  doorbuster_interval_minutes: null,
  is_wishlisted: 0,
  buy_armed: 0,
  buy_quantity: 1,
  low_alert_mode: 'all',
  count_all_conditions: 0,
  below_usual_pct: null,
  any_drop: null,
} as const;

/** Tables with something of the owner's (or of whoever saw their wishlist) about an item. */
export const OWNERS_TABLES = [
  'replaced_links', 'item_tags', 'project_trackers', 'purchases', 'purchase_intents', 'wishlist_claims',
] as const;

export interface MadeAs {
  tracker_id: number;
  store_id: number | null;
  link_changed: number;
  name_hash: string | null;
  target_set: number | null;
}

/** 0, '' and nothing are the same setting: off. */
const same = (a: unknown, b: unknown): boolean => (a || null) === (b || null);

export function isTouched(made: MadeAs): boolean {
  const db = getDb();
  const item = db.prepare('SELECT * FROM trackers WHERE id = ?').get(made.tracker_id) as Tracker & Record<string, unknown>;
  if (made.name_hash === null || hashOf(item.name) !== made.name_hash) return true;
  if (!same(item.threshold_price, made.target_set)) return true;
  // 'error' and 'blocked' are the app's own.
  if (item.status === 'paused' || item.status === 'purchased') return true;
  if (Object.entries(AS_MADE).some(([field, value]) => !same(item[field], value))) return true;

  const stores = db.prepare('SELECT id, condition FROM tracker_urls WHERE tracker_id = ?').all(made.tracker_id) as { id: number; condition: string }[];
  if (made.link_changed === 1 || stores.length !== 1 || stores[0].id !== made.store_id || stores[0].condition !== 'new') return true;

  return OWNERS_TABLES.some(table => db.prepare(`SELECT 1 FROM ${table} WHERE tracker_id = ? LIMIT 1`).get(made.tracker_id) !== undefined);
}
