import { randomBytes } from 'crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { config } from '../config.js';
import { logger } from '../logger.js';

/**
 * Product pictures on disk: DATA_DIR/product-pictures/<file_id>.webp, next to
 * the database (git-ignored, never served as a folder). Names are random;
 * no part of a path ever comes from a page or a user.
 */
let dir: string = join(dirname(config.databasePath), 'product-pictures');

/** 128 random bits: the name is all it takes to see a picture. */
export const FILE_ID = /^[0-9a-f]{32}$/;
/** A name this module writes: `<file_id>.webp`, or its `.tmp` during a write. */
const STORED_NAME = /^([0-9a-f]{32})\.webp(\.tmp)?$/;
/** A file no row points at is left this long first. */
export const ORPHAN_GRACE_MS = 60 * 60 * 1000;
/** The same when the folder is full. A file and its row land in one go, so minutes are plenty. */
export const FULL_GRACE_MS = 5 * 60 * 1000;

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

export function picturesDir(): string {
  return dir;
}

/** Tests only. */
export function _setPicturesDirForTests(d: string): void {
  dir = d;
}

function pathOf(fileId: string): string {
  if (!FILE_ID.test(fileId)) throw new Error('bad picture file id');
  return join(dir, `${fileId}.webp`);
}

export function pictureExists(fileId: string): boolean {
  return existsSync(pathOf(fileId));
}

/** Write a picture under a new name, and return that. A reader never sees half a file. */
export function writePicture(data: Buffer): string {
  const fileId = randomBytes(16).toString('hex');
  const path = pathOf(fileId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // wx: never through a file or link that is already there.
  writeFileSync(`${path}.tmp`, data, { mode: 0o600, flag: 'wx' });
  renameSync(`${path}.tmp`, path);
  return fileId;
}

export function removePicture(fileId: string): void {
  try {
    unlinkSync(pathOf(fileId));
  } catch (err) {
    // Not fatal: no row points at it, so the nightly clean-up tries again.
    if (!isMissing(err)) logger.error({ err, fileId }, 'pictures: could not remove a file');
  }
}

interface StoredFile {
  name: string;
  fileId: string;
  tmp: boolean;
  bytes: number;
  modifiedMs: number;
}

/**
 * The folder's own files: plain ones, under a name we write. Anything else in
 * it isn't ours and is left out, a link too, wherever it leads. Throws if the
 * folder itself is a link or isn't a folder.
 */
function storedFiles(): StoredFile[] {
  let names: string[];
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error('the pictures folder is not a plain folder');
    names = readdirSync(dir);
  } catch (err) {
    if (isMissing(err)) return []; // no picture yet
    throw err;
  }
  const files: StoredFile[] = [];
  for (const name of names) {
    const m = STORED_NAME.exec(name);
    if (!m) continue;
    try {
      const s = lstatSync(join(dir, name));
      if (s.isFile()) files.push({ name, fileId: m[1], tmp: !!m[2], bytes: s.size, modifiedMs: s.mtimeMs });
    } catch (err) {
      if (!isMissing(err)) throw err; // else removed meanwhile
    }
  }
  return files;
}

export function folderBytes(): number {
  return storedFiles().reduce((sum, f) => sum + f.bytes, 0);
}

/**
 * Remove the files no row points at: a removed item's or store's, a replaced
 * picture's, an interrupted write's. `inUse` is asked after the folder was
 * listed, and a file younger than `graceMs` always stays, so one that was
 * just saved and has no row yet is safe.
 */
export function removeOrphans(inUse: () => ReadonlySet<string>, nowMs: number, graceMs: number = ORPHAN_GRACE_MS): number {
  const files = storedFiles();
  const known = inUse();
  let removed = 0;
  for (const f of files) {
    if ((!f.tmp && known.has(f.fileId)) || nowMs - f.modifiedMs < graceMs) continue;
    try {
      unlinkSync(join(dir, f.name));
      removed++;
    } catch (err) {
      if (!isMissing(err)) logger.error({ err, name: f.name }, 'pictures: could not remove a file');
    }
  }
  return removed;
}
