import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { buildManifest, readManifest, cleanNote, validateManifest, MAX_NOTES, NOTE_MAX, type GitRunner } from './manifest.js';

// A throwaway repo with made-up commits: the real git parses the trailers.
let repo: string;
const git: GitRunner = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const run = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
const commit = (message: string, files: Record<string, string> = {}) => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
  run('add', '-A');
  run('commit', '--allow-empty', '-q', '-m', message);
  return run('rev-parse', 'HEAD').trim();
};

let base: string;
let head: string;

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'pt-manifest-'));
  run('init', '-q', '-b', 'main');
  base = commit('chore: start', { 'changes/README.md': 'How to write a note.', 'changes/old.md': 'An older note.' });
  commit('feat: clickable links\n\nBody text.\n\nFeedback-Id: 12\nCo-Authored-By: Test <test@example.com>', {
    'changes/links.md': 'Every link in the app\nis now clickable.\n',
  });
  commit('fix: two items\n\nFeedback-Id: 15\nFeedback-Id: 12');
  // Not a trailer: quoted in the middle of the body, followed by more prose.
  commit('docs: mention\n\nWrite Feedback-Id: 99 in a trailer.\n\nMore text after it.');
  commit('fix: bad trailer values\n\nFeedback-Id: 0\nFeedback-Id: abc\nFeedback-Id: 7x');
  head = commit('chore: edit README only', { 'changes/README.md': 'Edited.' });
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('buildManifest', () => {
  it('collects Feedback-Id trailers and the notes added in prev..sha', () => {
    expect(buildManifest(git, base, head)).toEqual({
      sha: head,
      prev_sha: base,
      feedback_ids: [12, 15],
      notes: ['Every link in the app is now clickable.'],
    });
  });

  it('ignores trailer-looking text in a body, invalid ids, the README and notes from before prev', () => {
    const m = buildManifest(git, base, head);
    expect(m.feedback_ids).not.toContain(99);
    expect(m.feedback_ids).not.toContain(0);
    expect(m.notes.join(' ')).not.toMatch(/older note|How to write|Edited/);
  });

  it('a first deploy (no prev, or a prev the repo has never seen) has no ids or notes, and says why', () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    expect(buildManifest(git, null, head, warn)).toEqual({ sha: head, prev_sha: null, feedback_ids: [], notes: [] });
    expect(warnings).toEqual([]);
    expect(buildManifest(git, 'f'.repeat(40), head, warn)).toEqual({ sha: head, prev_sha: null, feedback_ids: [], notes: [] });
    expect(buildManifest(git, 'junk\nmore', head, warn)).toEqual({ sha: head, prev_sha: null, feedback_ids: [], notes: [] });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/not in this repo/);
    expect(warnings[1]).toMatch(/not a full SHA/);
  });

  it('redeploying the same commit, or rolling back to an older one, has no ids or notes', () => {
    expect(buildManifest(git, head, head)).toMatchObject({ feedback_ids: [], notes: [] });
    expect(buildManifest(git, head, base)).toMatchObject({ sha: base, prev_sha: head, feedback_ids: [], notes: [] });
  });

  it(`caps notes at ${MAX_NOTES} and each at ${NOTE_MAX} characters, skips oversized files, and says so`, () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < MAX_NOTES + 5; i++) files[`changes/n${String(i).padStart(2, '0')}.md`] = `Note ${i}.`;
    files['changes/aaa-long.md'] = 'x'.repeat(NOTE_MAX + 50);
    files['changes/aab-huge.md'] = 'y'.repeat(5000);
    const many = commit('feat: many notes', files);
    const warnings: string[] = [];
    const m = buildManifest(git, head, many, w => warnings.push(w));
    expect(m.notes).toHaveLength(MAX_NOTES);
    expect(Array.from(m.notes[0])).toHaveLength(NOTE_MAX);
    expect(m.notes[0].endsWith('…')).toBe(true);
    expect(m.notes.join('')).not.toContain('yyy');
    expect(warnings.some(w => /aab-huge\.md is over/.test(w))).toBe(true);
    expect(warnings.some(w => /more than 20 notes/.test(w))).toBe(true);
  });

  it('throws when the commit to deploy does not exist', () => {
    expect(() => buildManifest(git, base, '0'.repeat(40))).toThrow();
  });
});

describe('buildManifest: odd entries in changes/', () => {
  it('a submodule (gitlink) named like a note is skipped with a warning, not a failed deploy', () => {
    const before = run('rev-parse', 'HEAD').trim();
    // A gitlink pointing at a commit this repo doesn't have.
    // (Staged by hand: `add -A` would drop it, as nothing is on disk there.)
    run('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},changes/sub.md`);
    writeFileSync(join(repo, 'changes/real.md'), 'A real note.');
    run('add', 'changes/real.md');
    run('commit', '-q', '-m', 'chore: odd entry');
    const after = run('rev-parse', 'HEAD').trim();
    expect(run('ls-tree', after, '--', 'changes/sub.md')).toMatch(/^160000 commit /);
    const warnings: string[] = [];
    const m = buildManifest(git, before, after, w => warnings.push(w));
    expect(m.notes).toEqual(['A real note.']);
    expect(warnings).toEqual(['changes/sub.md is not a regular file; skipped']);
  });
});

describe('cleanNote', () => {
  it('drops control and invisible format characters (bidi overrides, zero-width)', () => {
    expect(cleanNote('Fixed\u0000 the\u001b[31m alerts\u202e page\u200b.\u007f')).toBe('Fixed the[31m alerts page.');
  });
  it('leaves no double space where a stripped character stood, and keeps joined emoji whole', () => {
    expect(cleanNote('a \u200b b')).toBe('a b');
    const family = '👨\u200d👩\u200d👧';
    expect(cleanNote(`New ${family} icons`)).toBe(`New ${family} icons`);
  });
  it('truncates by code point, never splitting an emoji, and the schema accepts the result', () => {
    const note = cleanNote('😀'.repeat(NOTE_MAX + 10));
    expect(Array.from(note)).toHaveLength(NOTE_MAX);
    expect(note.endsWith('…')).toBe(true);
    expect(note).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no lone high surrogate
    expect(() => validateManifest({ sha: 'a'.repeat(40), prev_sha: null, feedback_ids: [], notes: [note] })).not.toThrow();
  });
});

describe('write-manifest CLI', () => {
  const tsx = resolve(import.meta.dirname, '../../node_modules/.bin/tsx');
  const cli = (prev: string, out: string) =>
    execFileSync(tsx, [resolve(import.meta.dirname, 'write-manifest.ts'), prev, head, out], { cwd: repo, stdio: 'pipe' });

  it('writes a manifest the server reads back', () => {
    const out = join(repo, 'release.json');
    cli(base, out);
    expect(readManifest(out)).toEqual({ sha: head, prev_sha: base, feedback_ids: [12, 15], notes: ['Every link in the app is now clickable.'] });
  });

  it('with an empty previous commit (first deploy) writes a manifest with no range', () => {
    const out = join(repo, 'release-first.json');
    cli('', out);
    expect(readManifest(out)).toEqual({ sha: head, prev_sha: null, feedback_ids: [], notes: [] });
  });
});

describe('readManifest', () => {
  it('no file: null (a dev run)', () => {
    expect(readManifest(join(repo, 'nope.json'))).toBeNull();
  });

  it('a malformed manifest throws instead of starting unversioned', () => {
    const bad = join(repo, 'bad.json');
    writeFileSync(bad, JSON.stringify({ sha: 'not-a-sha', prev_sha: null, feedback_ids: [], notes: [] }));
    expect(() => readManifest(bad)).toThrow();
    writeFileSync(bad, '{not json');
    expect(() => readManifest(bad)).toThrow();
  });

  it('reads back a valid one', () => {
    const ok = join(repo, 'ok.json');
    const m = { sha: head, prev_sha: null, feedback_ids: [3], notes: ['A note.'] };
    writeFileSync(ok, JSON.stringify(m));
    expect(readManifest(ok)).toEqual(m);
    expect(JSON.parse(readFileSync(ok, 'utf8'))).toEqual(m);
  });
});
