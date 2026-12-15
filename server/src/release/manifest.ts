import { readFileSync } from 'fs';
import { z } from 'zod';

/**
 * The release manifest the deploy writes next to the server build
 * (scripts/deploy-local.sh → dist/release.json). It says which commit is
 * live, which one it replaced, which feedback items its commits say they
 * fix, and the user-facing notes its PRs added.
 *
 * Everything in it comes from commits that reached main through review:
 * the deploy only ever checks out a main SHA, and the range scanned is the
 * previous deployed SHA..this one.
 */
export interface ReleaseManifest {
  sha: string;
  prev_sha: string | null;
  /** From `Feedback-Id: N` commit trailers, de-duplicated, ascending. */
  feedback_ids: number[];
  /** One line each, from changes/*.md files added in the range. */
  notes: string[];
}

/** At most this many notes per release, each at most NOTE_MAX characters. */
export const MAX_NOTES = 20;
export const NOTE_MAX = 300;

const SHA = /^[0-9a-f]{40}$/;

const manifestSchema = z.object({
  sha: z.string().regex(SHA),
  prev_sha: z.string().regex(SHA).nullable(),
  feedback_ids: z.array(z.number().int().positive()),
  // Code points, as cleanNote counts them (not UTF-16 units).
  notes: z.array(z.string().min(1).refine(s => Array.from(s).length <= NOTE_MAX)).max(MAX_NOTES),
});

/** Runs git with these arguments in the repo and returns stdout. Throws on failure. */
export type GitRunner = (args: string[]) => string;

/** A note file bigger than this is skipped (notes are a sentence or two). */
const NOTE_FILE_MAX_BYTES = 4096;

/**
 * Note text as shown to users: one line, no control or invisible format
 * characters (bidi overrides, zero-width spaces), at most NOTE_MAX code
 * points. The zero-width joiner stays: joined emoji need it.
 */
export function cleanNote(raw: string): string {
  const text = raw
    .replace(/\s+/g, ' ')
    .replace(/(?!\u200d)[\p{Cc}\p{Cf}]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const points = Array.from(text);
  return points.length > NOTE_MAX ? `${points.slice(0, NOTE_MAX - 1).join('')}…` : text;
}

/**
 * Build the manifest for deploying `sha` over `prevSha`, the last build that
 * came up. With no usable `prevSha` (a first deploy, or a commit this repo
 * doesn't have) there is no range to scan. `warn` gets anything skipped.
 */
export function buildManifest(
  git: GitRunner, prevSha: string | null, sha: string, warn: (msg: string) => void = () => {},
): ReleaseManifest {
  const full = git(['rev-parse', '--verify', `${sha}^{commit}`]).trim();
  let prev: string | null = null;
  if (prevSha && SHA.test(prevSha)) {
    try {
      prev = git(['rev-parse', '--verify', '--quiet', `${prevSha}^{commit}`]).trim() || null;
    } catch {
      prev = null;
    }
    if (!prev) warn(`previous commit ${prevSha.slice(0, 12)} not in this repo; no notes or feedback ids for this release`);
  } else if (prevSha) {
    warn(`previous commit "${prevSha.slice(0, 64)}" is not a full SHA; no notes or feedback ids for this release`);
  }
  if (!prev || prev === full) return { sha: full, prev_sha: prev, feedback_ids: [], notes: [] };

  const range = `${prev}..${full}`;
  // Git's own trailer parser: only real trailers count, not "Feedback-Id:"
  // quoted in the middle of a message.
  const trailerOut = git(['log', '--format=%(trailers:key=Feedback-Id,valueonly,separator=%x0A)', range]);
  if (trailerOut.includes('%(trailers')) {
    // A git too old for these options prints the placeholder as is.
    throw new Error('git is too old to read Feedback-Id trailers (needs git 2.22+)');
  }
  const ids = new Set<number>();
  for (const line of trailerOut.split('\n')) {
    const v = line.trim();
    if (/^[1-9]\d{0,8}$/.test(v)) ids.add(Number(v));
  }

  const added = git(['diff', '--name-only', '--diff-filter=A', prev, full, '--', 'changes/'])
    .split('\n')
    .map(s => s.trim())
    .filter(p => /^changes\/[^/]+\.md$/.test(p) && p !== 'changes/README.md')
    .sort();
  const notes: string[] = [];
  for (const path of added) {
    if (notes.length >= MAX_NOTES) {
      warn(`more than ${MAX_NOTES} notes; ${path} and later ones left out`);
      break;
    }
    // ls-tree reads the entry without needing its object, so a submodule
    // (gitlink) or symlink is skipped rather than failing the deploy.
    const entry = /^(\d{6}) (\w+) ([0-9a-f]{40})\t/.exec(git(['ls-tree', full, '--', path]));
    if (!entry || entry[2] !== 'blob' || (entry[1] !== '100644' && entry[1] !== '100755')) {
      warn(`${path} is not a regular file; skipped`);
      continue;
    }
    if (Number(git(['cat-file', '-s', entry[3]]).trim()) > NOTE_FILE_MAX_BYTES) { warn(`${path} is over ${NOTE_FILE_MAX_BYTES} bytes; skipped`); continue; }
    const text = cleanNote(git(['cat-file', 'blob', entry[3]]));
    if (text) notes.push(text);
  }

  return validateManifest({ sha: full, prev_sha: prev, feedback_ids: [...ids].sort((a, b) => a - b), notes });
}

/** The server's own check, run by the writer too, so a bad manifest fails the deploy before the restart. */
export function validateManifest(value: unknown): ReleaseManifest {
  return manifestSchema.parse(value);
}

/**
 * Read and validate a manifest file. Returns null when there is none (a
 * dev or test run). A manifest that exists but is malformed throws; the
 * startup caller logs it and serves with version "unknown".
 */
export function readManifest(path: string): ReleaseManifest | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  return validateManifest(JSON.parse(raw));
}
