import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { logger } from '../logger.js';
import { allAttachmentFileIds, attachmentsClosedBefore, deleteAttachmentRows } from './queries.js';
import { STORED_NAME, removeFiles, removeStoredNames, uploadsDir } from './storage.js';

/** Screenshots are deleted this long after their item is closed (Andy, design §13). */
export const RETENTION_DAYS = 90;
/** A file with no row is left this long first: a submission writes files before its rows. */
export const ORPHAN_GRACE_MS = 60 * 60 * 1000;

/**
 * Nightly: delete screenshots of items closed more than RETENTION_DAYS ago
 * (the text stays), and files no row points at (a deleted user's, a
 * submission that failed after writing, an interrupted write's .tmp).
 */
export function sweepFeedbackFiles(nowMs: number = Date.now()): { expired: number; orphans: number } {
  const expired = attachmentsClosedBefore(new Date(nowMs - RETENTION_DAYS * 86_400_000).toISOString());
  if (expired.length) {
    deleteAttachmentRows(expired.map(e => e.id));
    removeFiles(expired.map(e => e.file_id));
  }

  let names: string[] = [];
  try {
    names = readdirSync(uploadsDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.error({ err, dir: uploadsDir() }, 'feedback: could not list uploads');
  }
  const known = allAttachmentFileIds();
  const orphans = names.filter(name => {
    const m = STORED_NAME.exec(name);
    if (!m) return false; // not ours: leave it alone
    const isTmp = !!m[2];
    if (!isTmp && known.has(m[1])) return false;
    try {
      return nowMs - statSync(join(uploadsDir(), name)).mtimeMs >= ORPHAN_GRACE_MS;
    } catch {
      return false; // removed meanwhile
    }
  });
  removeStoredNames(orphans);

  if (expired.length || orphans.length) {
    logger.info({ expired: expired.length, orphans: orphans.length }, 'feedback: swept screenshot files');
  }
  return { expired: expired.length, orphans: orphans.length };
}
