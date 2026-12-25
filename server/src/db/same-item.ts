import { normalizeTrackerUrl } from '../lib/normalize-url.js';
import { getDb } from './connection.js';

/** What makes two links the same page. */
export const pageKey = (url: string): string => normalizeTrackerUrl(url) ?? url;

/** This user's item that has one of these pages, as its link or where a store of it leads. */
export function itemWith(userId: number, urls: string[]): { tracker_id: number; name: string } | null {
  const row = getDb().prepare(`
    SELECT t.id AS tracker_id, t.name FROM trackers t
    WHERE t.user_id = @userId AND (
      t.normalized_url IN (SELECT value FROM json_each(@pages)) OR t.url IN (SELECT value FROM json_each(@pages))
      OR EXISTS (SELECT 1 FROM tracker_urls s WHERE s.tracker_id = t.id
        AND (s.page_key IN (SELECT value FROM json_each(@pages)) OR s.url IN (SELECT value FROM json_each(@pages)))))
    ORDER BY t.id LIMIT 1
  `).get({ userId, pages: JSON.stringify([...new Set(urls.flatMap(u => [u, pageKey(u)]))]) });
  return (row as { tracker_id: number; name: string } | undefined) ?? null;
}
