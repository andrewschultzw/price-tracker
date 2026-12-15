import { renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getDb } from '../db/connection.js';
import { logger } from '../logger.js';
import { readManifest, type ReleaseManifest } from './manifest.js';

/** Release dates are Andy's local calendar day. */
export const RELEASE_TZ = 'America/Chicago';

/**
 * Written next to the DB once this build's release is recorded. The deploy
 * reads it for the start of the next release's range (PREV..SHA), so the
 * range always starts at a build that really came up, not merely one the
 * deploy restarted into.
 */
export const LAST_DEPLOYED_FILE = 'last-deployed-sha';

export interface Release {
  version: string;
  sha: string;
  prev_sha: string | null;
  notes: string[];
  feedback_ids: number[];
  deployed_at: string;
}

interface ReleaseRow { version: string; sha: string; prev_sha: string | null; notes: string; feedback_ids: string; deployed_at: string }

const toRelease = (r: ReleaseRow): Release => ({
  ...r,
  notes: JSON.parse(r.notes) as string[],
  feedback_ids: JSON.parse(r.feedback_ids) as number[],
});

/** `vYY.MM.DD` for an instant, in Central time. */
export function versionBase(nowMs: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: RELEASE_TZ, year: '2-digit', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find(p => p.type === t)!.value;
  return `v${get('year')}.${get('month')}.${get('day')}`;
}

/**
 * The version for a new release: the day's base for the first release that
 * day, then one past the highest `.N` used that day (`.2`, `.3`, ...). The
 * highest, not a count, so a gap can never hand out a version twice.
 */
export function nextVersion(nowMs: number, existing: string[]): string {
  const base = versionBase(nowMs);
  let highest = 0;
  for (const v of existing) {
    if (v === base) highest = Math.max(highest, 1);
    else if (v.startsWith(`${base}.`)) {
      const n = Number(v.slice(base.length + 1));
      if (Number.isInteger(n) && n > 0) highest = Math.max(highest, n);
    }
  }
  return highest === 0 ? base : `${base}.${highest + 1}`;
}

/**
 * Record the release in a manifest, once per commit. A restart of the same
 * build finds its row and changes nothing. Returns the release.
 */
export function recordRelease(manifest: ReleaseManifest, nowMs: number = Date.now()): Release {
  const db = getDb();
  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM releases WHERE sha = ?').get(manifest.sha) as ReleaseRow | undefined;
    if (existing) return toRelease(existing);
    const versions = (db.prepare('SELECT version FROM releases').all() as { version: string }[]).map(r => r.version);
    const row: ReleaseRow = {
      version: nextVersion(nowMs, versions),
      sha: manifest.sha,
      prev_sha: manifest.prev_sha,
      notes: JSON.stringify(manifest.notes),
      feedback_ids: JSON.stringify(manifest.feedback_ids),
      deployed_at: new Date(nowMs).toISOString(),
    };
    db.prepare(
      `INSERT INTO releases (version, sha, prev_sha, notes, feedback_ids, deployed_at)
       VALUES (@version, @sha, @prev_sha, @notes, @feedback_ids, @deployed_at)`,
    ).run(row);
    logger.info(
      { version: row.version, sha: row.sha.slice(0, 12), prev_sha: row.prev_sha?.slice(0, 12) ?? null, notes: manifest.notes.length, feedback_ids: manifest.feedback_ids.length },
      'release recorded',
    );
    return toRelease(row);
  })();
}

/** What this process is serving: a version, "dev" (no manifest) or "unknown" (the release step failed). */
let current: { version: string; sha: string | null } = { version: 'dev', sha: null };

export function currentRelease(): { version: string; sha: string | null } {
  return current;
}

/**
 * Startup: read the deploy's manifest, record the release, and mark this
 * build as the last one deployed. Never throws: a broken manifest must not
 * take the site down after the deploy has already restarted it. A failure
 * is logged at error level and the version reads "unknown" (in /api/health
 * too), and last-deployed-sha is left alone, so the next deploy's range
 * still starts at the last build that recorded its release.
 */
export function startRelease(manifestPath: string, stateDir: string, nowMs: number = Date.now()): void {
  try {
    const manifest = readManifest(manifestPath);
    if (!manifest) {
      current = { version: 'dev', sha: null };
      logger.info({ manifestPath }, 'release: no manifest, version "dev"');
      return;
    }
    const release = recordRelease(manifest, nowMs);
    current = { version: release.version, sha: release.sha };
    logger.info({ version: release.version, sha: release.sha.slice(0, 12) }, 'release: serving');
    markDeployed(stateDir, release.sha);
  } catch (err) {
    current = { version: 'unknown', sha: null };
    logger.error({ err, manifestPath, stateDir }, 'release: could not record this build; serving with version "unknown"');
  }
}

/** Atomic write of last-deployed-sha. A failure is logged; the version this build serves is still right. */
function markDeployed(stateDir: string, sha: string): void {
  const file = join(stateDir, LAST_DEPLOYED_FILE);
  try {
    writeFileSync(`${file}.tmp`, `${sha}\n`);
    renameSync(`${file}.tmp`, file);
  } catch (err) {
    logger.error({ err, file, sha: sha.slice(0, 12) }, 'release: could not write last-deployed-sha; the next release will repeat this one\'s range');
  }
}

/** Tests only. */
export function _setCurrentReleaseForTests(v: { version: string; sha: string | null }): void {
  current = v;
}
