import { randomBytes } from 'crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { config } from '../config.js';
import { logger } from '../logger.js';

/**
 * Screenshots on disk: DATA_DIR/feedback-uploads/<file_id>.webp, next to the
 * DB (git-ignored, outside client/dist, never served statically). Names
 * are random; no part of a path ever comes from the user.
 */
let dir: string = join(dirname(config.databasePath), 'feedback-uploads');

export const FILE_ID = /^[0-9a-f]{32}$/;

export function uploadsDir(): string {
  return dir;
}

/** Tests only. */
export function _setUploadsDirForTests(d: string): void {
  dir = d;
}

export function newFileId(): string {
  return randomBytes(16).toString('hex');
}

export function filePath(fileId: string): string {
  if (!FILE_ID.test(fileId)) throw new Error(`bad file id: ${fileId.slice(0, 40)}`);
  return join(dir, `${fileId}.webp`);
}

/** Atomic: a reader never sees half a file. */
export function saveFile(fileId: string, data: Buffer): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = filePath(fileId);
  writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Remove screenshots by file id; a missing one is fine, anything else is logged. */
export function removeFiles(fileIds: string[]): void {
  removeStoredNames(fileIds.map(id => `${id}.webp`));
}

/** A name this module writes: `<file_id>.webp`, or its `.tmp` during a write. */
export const STORED_NAME = /^([0-9a-f]{32})\.webp(\.tmp)?$/;

/** Remove stored files by name (only names this module writes). */
export function removeStoredNames(names: string[]): void {
  for (const name of names) {
    if (!STORED_NAME.test(name)) {
      logger.error({ name: name.slice(0, 60) }, 'feedback: refusing to remove an unexpected file name');
      continue;
    }
    try {
      unlinkSync(join(dir, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error({ err, name }, 'feedback: could not remove a screenshot file');
      }
    }
  }
}
