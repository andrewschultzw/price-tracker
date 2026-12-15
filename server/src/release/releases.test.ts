import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import {
  versionBase, nextVersion, recordRelease, startRelease, currentRelease, LAST_DEPLOYED_FILE, _setCurrentReleaseForTests,
} from './releases.js';
import type { ReleaseManifest } from './manifest.js';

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
