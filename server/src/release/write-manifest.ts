/**
 * Deploy step: write the release manifest for the server to read at start.
 *
 *   node server/dist/release/write-manifest.js <prev-sha|""> <sha> <out-path>
 *
 * Run by scripts/deploy-local.sh from the repo root, after the server build.
 * Exits non-zero on any failure, which fails the deploy before the restart,
 * so the running version stays up and the deploy-failure alert fires.
 */
import { execFileSync } from 'child_process';
import { renameSync, writeFileSync } from 'fs';
import { buildManifest } from './manifest.js';

const [prevArg, sha, out] = process.argv.slice(2);
if (!sha || !out) {
  console.error('usage: write-manifest.js <prev-sha|""> <sha> <out-path>');
  process.exit(2);
}

const git = (args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
// buildManifest validates with the server's own schema before returning.
const manifest = buildManifest(git, prevArg || null, sha, msg => console.error(`release manifest: ${msg}`));

const tmp = `${out}.tmp`;
writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n');
renameSync(tmp, out);
console.error(
  `release manifest: sha=${manifest.sha.slice(0, 12)} prev=${manifest.prev_sha?.slice(0, 12) ?? 'none'} ` +
  `feedback_ids=${manifest.feedback_ids.length} notes=${manifest.notes.length}`,
);
