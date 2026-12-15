import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  versionBase, nextVersion, recordRelease, startRelease, currentRelease, latestReleaseNotes, LAST_DEPLOYED_FILE,
  FIXED_PER_RELEASE_CAP, _setCurrentReleaseForTests,
} from './releases.js';
import type { ReleaseManifest } from './manifest.js';
import { logger } from '../logger.js';

const sha = (c: string) => c.repeat(40);
const manifest = (s: string, notes: string[] = [], feedback_ids: number[] = []): ReleaseManifest =>
  ({ sha: sha(s), prev_sha: null, feedback_ids, notes });
const DAY = Date.parse('2026-12-15T18:00:00Z');

let dir: string;
beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  dir = mkdtempSync(join(tmpdir(), 'pt-release-'));
  _setCurrentReleaseForTests({ version: 'dev', sha: null });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('versionBase', () => {
  it('is the Central-time calendar day, not the UTC one', () => {
    // 03:00 UTC on Dec 16 is 21:00 on Dec 15 in Chicago (CST, UTC-6).
    expect(versionBase(Date.parse('2026-12-16T03:00:00Z'))).toBe('v26.12.15');
    expect(versionBase(Date.parse('2026-12-16T07:00:00Z'))).toBe('v26.12.16');
    // Summer: CDT, UTC-5.
    expect(versionBase(Date.parse('2026-07-04T04:30:00Z'))).toBe('v26.07.03');
  });
});

describe('nextVersion', () => {
  it('the first release of a day is the bare date; later ones count up from .2', () => {
    expect(nextVersion(DAY, [])).toBe('v26.12.15');
    expect(nextVersion(DAY, ['v26.12.14', 'v26.12.15'])).toBe('v26.12.15.2');
    expect(nextVersion(DAY, ['v26.12.15', 'v26.12.15.2'])).toBe('v26.12.15.3');
  });
  it('goes past the highest number used that day, so a gap never repeats a version', () => {
    expect(nextVersion(DAY, ['v26.12.15', 'v26.12.15.3'])).toBe('v26.12.15.4');
    expect(nextVersion(DAY, ['v26.12.15.2'])).toBe('v26.12.15.3');
  });
  it("doesn't count a different day that shares a prefix", () => {
    expect(nextVersion(DAY, ['v26.12.1', 'v26.12.1.2'])).toBe('v26.12.15');
  });
});

describe('recordRelease', () => {
  it('records a new commit with the next version, its notes and its feedback ids', () => {
    const r = recordRelease(manifest('a', ['Links are clickable.'], [12, 15]), DAY);
    expect(r).toMatchObject({ version: 'v26.12.15', sha: sha('a'), notes: ['Links are clickable.'], feedback_ids: [12, 15] });
    expect(recordRelease(manifest('b'), DAY + 3_600_000).version).toBe('v26.12.15.2');
  });

  it('a restart of the same build changes nothing', () => {
    const first = recordRelease(manifest('a', ['One.']), DAY);
    const again = recordRelease(manifest('a', ['Different.']), DAY + 86_400_000);
    expect(again).toEqual(first);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM releases').get()).toEqual({ n: 1 });
  });

  it('rolling back to a build that already has a row reuses its version', () => {
    recordRelease(manifest('a'), DAY);
    recordRelease(manifest('b'), DAY + 1000);
    expect(recordRelease(manifest('a'), DAY + 2000).version).toBe('v26.12.15');
  });
});

describe('recordRelease: marking feedback fixed', () => {
  // Made-up users and feedback only: this repo is public.
  let user: number;
  beforeEach(() => {
    user = Number(getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('fixer@example.test', 'h', 'F', 'user', 1)`,
    ).run().lastInsertRowid);
  });
  afterEach(() => vi.restoreAllMocks());

  const seed = (status: string): number => Number(getDb().prepare(
    `INSERT INTO feedback (user_id, message, status, created_at, updated_at)
     VALUES (?, 'A made-up report.', ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run(user, status).lastInsertRowid);
  const item = (id: number) => getDb().prepare('SELECT status, fixed_in, updated_at FROM feedback WHERE id = ?').get(id) as
    { status: string; fixed_in: string | null; updated_at: string };
  const events = (id?: number) => (id === undefined
    ? getDb().prepare('SELECT feedback_id, actor, actor_ref, from_status, to_status FROM feedback_events ORDER BY id').all()
    : getDb().prepare('SELECT feedback_id, actor, actor_ref, from_status, to_status FROM feedback_events WHERE feedback_id = ? ORDER BY id').all(id));
  const spyLogs = () => ({
    info: vi.spyOn(logger, 'info').mockImplementation(() => undefined as never),
    warn: vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never),
  });
  const logged = (spy: ReturnType<typeof spyLogs>['info'], msg: string) =>
    spy.mock.calls.filter(c => c[1] === msg).map(c => c[0]);

  it('flips only approved and in-progress items, records a deploy event, and logs the rest', () => {
    const { info, warn } = spyLogs();
    const approved = seed('approved');
    const inProgress = seed('in_progress');
    const submitted = seed('submitted');
    const notPlanned = seed('not_planned');
    const fixed = seed('fixed');
    getDb().prepare("UPDATE feedback SET fixed_in = 'v26.12.01' WHERE id = ?").run(fixed);
    const missing = 9999;

    recordRelease(manifest('a', [], [approved, inProgress, submitted, notPlanned, fixed, missing]), DAY);

    for (const [id, from] of [[approved, 'approved'], [inProgress, 'in_progress']] as const) {
      expect(item(id)).toMatchObject({ status: 'fixed', fixed_in: 'v26.12.15' });
      expect(item(id).updated_at).not.toBe('2026-12-01T00:00:00.000Z');
      expect(events(id)).toEqual([{ feedback_id: id, actor: 'deploy', actor_ref: 'v26.12.15', from_status: from, to_status: 'fixed' }]);
    }
    expect(item(submitted)).toEqual({ status: 'submitted', fixed_in: null, updated_at: '2026-12-01T00:00:00.000Z' });
    expect(item(notPlanned)).toEqual({ status: 'not_planned', fixed_in: null, updated_at: '2026-12-01T00:00:00.000Z' });
    expect(item(fixed)).toEqual({ status: 'fixed', fixed_in: 'v26.12.01', updated_at: '2026-12-01T00:00:00.000Z' });
    expect(events()).toHaveLength(2);

    expect(logged(info, 'release: feedback id not flipped')).toEqual([
      { version: 'v26.12.15', id: submitted, status: 'submitted' },
      { version: 'v26.12.15', id: notPlanned, status: 'not_planned' },
      { version: 'v26.12.15', id: fixed, status: 'fixed' },
      { version: 'v26.12.15', id: missing, status: 'missing' },
    ]);
    expect(logged(info, 'release: feedback marked fixed')).toEqual([
      { version: 'v26.12.15', flipped: [approved, inProgress], ignored: 4, skipped: 0 },
    ]);
    expect(warn).not.toHaveBeenCalled();
    // Ids and statuses only: the feedback text never reaches the log.
    expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls])).not.toContain('made-up report');
  });

  it('a second startup of the same build flips nothing more', () => {
    const first = seed('approved');
    recordRelease(manifest('a', [], [first]), DAY);
    const later = seed('approved');
    const { info } = spyLogs();
    recordRelease(manifest('a', [], [first, later]), DAY + 3_600_000);
    expect(item(later)).toMatchObject({ status: 'approved', fixed_in: null });
    expect(events()).toHaveLength(1);
    expect(logged(info, 'release: feedback marked fixed')).toEqual([]);
  });

  it('flips at most 20, the lowest ids, and logs the rest as skipped', () => {
    const { info, warn } = spyLogs();
    const ids = Array.from({ length: 25 }, () => seed('approved'));
    // The manifest is ascending already; the cap must not depend on it.
    recordRelease(manifest('a', [], [...ids].reverse()), DAY);
    const flipped = ids.slice(0, FIXED_PER_RELEASE_CAP);
    const skipped = ids.slice(FIXED_PER_RELEASE_CAP);
    expect(FIXED_PER_RELEASE_CAP).toBe(20);
    for (const id of flipped) expect(item(id).status).toBe('fixed');
    for (const id of skipped) expect(item(id)).toMatchObject({ status: 'approved', fixed_in: null });
    expect(warn.mock.calls).toEqual([[{ version: 'v26.12.15', skipped }, 'release: feedback ids over cap, not flipped']]);
    expect(logged(info, 'release: feedback marked fixed')).toEqual([
      { version: 'v26.12.15', flipped, ignored: 0, skipped: 5 },
    ]);
  });

  it('a later release the same day marks items fixed in its own .N version', () => {
    const a = seed('approved');
    const b = seed('in_progress');
    recordRelease(manifest('a', [], [a]), DAY);
    recordRelease(manifest('b', [], [b]), DAY + 3_600_000);
    expect(item(a).fixed_in).toBe('v26.12.15');
    expect(item(b).fixed_in).toBe('v26.12.15.2');
    expect(events(b)).toEqual([{ feedback_id: b, actor: 'deploy', actor_ref: 'v26.12.15.2', from_status: 'in_progress', to_status: 'fixed' }]);
  });

  it('a failure while flipping rolls back the release row and every flip; startRelease serves "unknown"', () => {
    const logError = vi.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    const { info } = spyLogs();
    const ok = seed('approved');
    const boom = seed('approved');
    // A real database failure on the second item, after the first has flipped.
    getDb().exec(`CREATE TRIGGER fail_flip BEFORE UPDATE ON feedback WHEN NEW.id = ${boom}
                  BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);

    expect(() => recordRelease(manifest('a', [], [ok, boom]), DAY)).toThrow('forced failure');
    writeFileSync(join(dir, 'release.json'), JSON.stringify(manifest('a', ['A note.'], [ok, boom])));
    startRelease(join(dir, 'release.json'), dir, DAY);

    expect(currentRelease()).toEqual({ version: 'unknown', sha: null });
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }),
      'release: could not record this build; serving with version "unknown"');
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM releases').get()).toEqual({ n: 0 });
    expect(item(ok)).toEqual({ status: 'approved', fixed_in: null, updated_at: '2026-12-01T00:00:00.000Z' });
    expect(events()).toEqual([]);
    expect(existsSync(join(dir, LAST_DEPLOYED_FILE))).toBe(false);
    // A rolled-back flip is never reported as done.
    expect(logged(info, 'release: feedback marked fixed')).toEqual([]);
  });
});

describe('latestReleaseNotes', () => {
  it('the served release and its notes', () => {
    recordRelease(manifest('a', ['Links are clickable.', 'Charts load faster.']), DAY);
    _setCurrentReleaseForTests({ version: 'v26.12.15', sha: sha('a') });
    expect(latestReleaseNotes()).toEqual({ version: 'v26.12.15', notes: ['Links are clickable.', 'Charts load faster.'] });
  });
  it('"dev" and "unknown" have no notes', () => {
    recordRelease(manifest('a', ['Links are clickable.']), DAY);
    for (const version of ['dev', 'unknown']) {
      _setCurrentReleaseForTests({ version, sha: null });
      expect(latestReleaseNotes()).toEqual({ version, notes: [] });
    }
  });
});

describe('startRelease', () => {
  const write = (m: unknown) => writeFileSync(join(dir, 'release.json'), typeof m === 'string' ? m : JSON.stringify(m));
  const lastDeployed = () => join(dir, LAST_DEPLOYED_FILE);

  it('no manifest: version "dev", and last-deployed-sha is not written', () => {
    startRelease(join(dir, 'release.json'), dir, DAY);
    expect(currentRelease()).toEqual({ version: 'dev', sha: null });
    expect(existsSync(lastDeployed())).toBe(false);
  });

  it('a manifest: records the release, serves its version, and marks the build as deployed', () => {
    write(manifest('a', ['A note.']));
    startRelease(join(dir, 'release.json'), dir, DAY);
    expect(currentRelease()).toEqual({ version: 'v26.12.15', sha: sha('a') });
    expect(readFileSync(lastDeployed(), 'utf8')).toBe(`${sha('a')}\n`);
    expect(existsSync(`${lastDeployed()}.tmp`)).toBe(false);
  });

  it('a restart of the same build keeps its version', () => {
    write(manifest('a'));
    startRelease(join(dir, 'release.json'), dir, DAY);
    startRelease(join(dir, 'release.json'), dir, DAY + 86_400_000);
    expect(currentRelease().version).toBe('v26.12.15');
  });

  it('a malformed manifest never throws: version "unknown", nothing recorded, last-deployed-sha left alone', () => {
    writeFileSync(lastDeployed(), `${sha('0')}\n`);
    for (const bad of ['{not json', { sha: 'nope', prev_sha: null, feedback_ids: [], notes: [] }]) {
      write(bad);
      expect(() => startRelease(join(dir, 'release.json'), dir, DAY)).not.toThrow();
      expect(currentRelease()).toEqual({ version: 'unknown', sha: null });
    }
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM releases').get()).toEqual({ n: 0 });
    expect(readFileSync(lastDeployed(), 'utf8')).toBe(`${sha('0')}\n`);
  });

  it("can't write last-deployed-sha: no crash, and the recorded version is still served", () => {
    write(manifest('a'));
    expect(() => startRelease(join(dir, 'release.json'), join(dir, 'missing-dir'), DAY)).not.toThrow();
    expect(currentRelease()).toEqual({ version: 'v26.12.15', sha: sha('a') });
  });
});
