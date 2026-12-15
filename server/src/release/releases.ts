import { renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getDb } from '../db/connection.js';
import { logger } from '../logger.js';
import { readManifest, type ReleaseManifest } from './manifest.js';
import { applyFeedbackStatusMove } from '../feedback/admin-queries.js';
import { allowedDeployMoves } from '../feedback/transitions.js';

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

/** At most this many feedback items are marked fixed by one release. */
export const FIXED_PER_RELEASE_CAP = 20;

interface FixedInResult {
  flipped: number[];
  /** Ids left alone: in another status, or missing. */
  ignored: { id: number; status: string }[];
  /** Ids past the cap, never looked at. */
  skipped: number[];
}

/**
 * Mark the release's feedback items fixed in `version`: the lowest
 * FIXED_PER_RELEASE_CAP ids, and of those only the approved or in-progress
 * ones. Runs inside recordRelease's transaction, so a failure here undoes
 * the release row and every flip. Logs nothing itself: the caller logs once
 * the transaction has committed, so a rolled-back flip is never reported.
 */
function markFixedIn(version: string, feedbackIds: number[]): FixedInResult {
  const ids = [...new Set(feedbackIds)].sort((a, b) => a - b);
  const result: FixedInResult = { flipped: [], ignored: [], skipped: ids.slice(FIXED_PER_RELEASE_CAP) };
  const by = { actor: 'deploy' as const, ref: version, allowed: allowedDeployMoves };
  for (const id of ids.slice(0, FIXED_PER_RELEASE_CAP)) {
    const change = applyFeedbackStatusMove(id, 'fixed', by, { fixedIn: version });
    if (change.ok) result.flipped.push(id);
    else result.ignored.push({ id, status: change.reason === 'not_found' ? 'missing' : change.from });
  }
  return result;
}

/** Ids and statuses only: never feedback text. */
function logFixedIn(version: string, r: FixedInResult): void {
  if (r.skipped.length > 0) {
    logger.warn({ version, skipped: r.skipped }, 'release: feedback ids over cap, not flipped');
  }
  for (const { id, status } of r.ignored) {
    logger.info({ version, id, status }, 'release: feedback id not flipped');
  }
  logger.info(
    { version, flipped: r.flipped, ignored: r.ignored.length, skipped: r.skipped.length },
    'release: feedback marked fixed',
  );
}

/**
 * Record the release in a manifest, once per commit, and mark the feedback
 * items it fixes, in the same transaction. A restart of the same build finds
 * its row and changes nothing. Returns the release.
 */
export function recordRelease(manifest: ReleaseManifest, nowMs: number = Date.now()): Release {
  const db = getDb();
  const { release, fixedIn } = db.transaction((): { release: Release; fixedIn?: FixedInResult } => {
    const existing = db.prepare('SELECT * FROM releases WHERE sha = ?').get(manifest.sha) as ReleaseRow | undefined;
    if (existing) return { release: toRelease(existing) };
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
    return { release: toRelease(row), fixedIn: markFixedIn(row.version, manifest.feedback_ids) };
  })();
  if (fixedIn) logFixedIn(release.version, fixedIn);
  return release;
}

/** What this process is serving: a version, "dev" (no manifest) or "unknown" (the release step failed). */
let current: { version: string; sha: string | null } = { version: 'dev', sha: null };

export function currentRelease(): { version: string; sha: string | null } {
  return current;
}

/**
 * The newest version we can name: normally the one being served; when this
 * build's release step failed ("unknown"), the newest recorded release
 * instead. With no releases recorded at all, "unknown". "dev" stays "dev".
 * Used for a new user's "seen" release (so they skip notes from before they
 * joined) and for fixed_in when the admin marks an item fixed by hand.
 */
export function latestKnownVersion(): string {
  const { version } = current;
  if (version !== 'unknown') return version;
  const row = getDb().prepare('SELECT version FROM releases ORDER BY deployed_at DESC, rowid DESC LIMIT 1').get() as
    { version: string } | undefined;
  return row?.version ?? 'unknown';
}

/** The release this process serves, with its notes. "dev" and "unknown" have none. */
export function latestReleaseNotes(): { version: string; notes: string[] } {
  const { version, sha } = current;
  if (!sha) return { version, notes: [] };
  const row = getDb().prepare('SELECT notes FROM releases WHERE sha = ?').get(sha) as { notes: string } | undefined;
  return { version, notes: row ? JSON.parse(row.notes) as string[] : [] };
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
