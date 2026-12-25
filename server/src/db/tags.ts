import { getDb } from './connection.js';
import { plainName } from '../lib/plain-name.js';

// The owner's own labels on their items (item_tags, migration v52). Private:
// only routes/owner-view.ts and the tag routes read them, so that nothing
// that reads whole items (public pages, the wishlist, exports) can carry one.

/** The longest tag, as the page's own maxLength counts it. */
export const TAG_MAX_LENGTH = 30;
export const TAGS_PER_ITEM = 10;

/** What makes two tags the same: "Garden" and "garden" are one, and so are two that only differ in what can't be seen. */
const keyOf = (tag: string) => tag.replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\s+/g, ' ').trim().normalize('NFC').toLowerCase();

/** Each item's tags, in alphabetical order; items without one are left out. */
export function tagsOf(trackerIds: number[]): Map<number, string[]> {
  const rows = getDb().prepare(
    'SELECT tracker_id, tag FROM item_tags WHERE tracker_id IN (SELECT value FROM json_each(?))',
  ).all(JSON.stringify(trackerIds)) as { tracker_id: number; tag: string }[];
  const tags = new Map<number, string[]>();
  for (const r of rows) tags.set(r.tracker_id, [...(tags.get(r.tracker_id) ?? []), r.tag]);
  for (const own of tags.values()) own.sort((a, b) => a.localeCompare(b));
  return tags;
}

/**
 * Put a tag on an item of this user's. Null when done (or it was there
 * already), else why not. A tag the user has elsewhere keeps the spelling
 * it has there.
 */
export function addTag(trackerId: number, userId: number, typed: string): string | null {
  const tag = plainName(typed);
  if (tag === '') return 'Type a tag first.';
  if (tag.length > TAG_MAX_LENGTH) return `A tag can be at most ${TAG_MAX_LENGTH} characters.`;
  const db = getDb();
  const key = keyOf(tag);
  return db.transaction(() => {
    const has = (tagsOf([trackerId]).get(trackerId) ?? []).map(keyOf);
    if (has.includes(key)) return null;
    if (has.length >= TAGS_PER_ITEM) return `An item can have at most ${TAGS_PER_ITEM} tags.`;
    const known = db.prepare('SELECT tag FROM item_tags WHERE user_id = ? AND tag_key = ? LIMIT 1').pluck().get(userId, key) as string | undefined;
    db.prepare('INSERT INTO item_tags (user_id, tracker_id, tag, tag_key) VALUES (?, ?, ?, ?)').run(userId, trackerId, known ?? tag, key);
    return null;
  })();
}

/** Take a tag off an item; nothing happens when it isn't there. */
export function removeTag(trackerId: number, tag: string): void {
  getDb().prepare('DELETE FROM item_tags WHERE tracker_id = ? AND tag_key = ?').run(trackerId, keyOf(plainName(tag)));
}
