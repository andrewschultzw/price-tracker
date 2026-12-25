import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

/**
 * scripts/deploy.sh must do nothing unless told to. A wrong script must be
 * harmless here too, so what runs is never the script itself:
 * - a copy in an empty temporary folder, with addresses that lead nowhere
 *   (harmlessCopy, which throws before anything is started if it can't make
 *   one, or if the script has a way past the stand-ins);
 * - with the stand-ins' folder as its whole PATH, no startup files, and that
 *   folder as its home;
 * - every stand-in only notes how it was called and fails, which ends the
 *   script (set -e) at the first one.
 */
const DEPLOY = fileURLToPath(new URL('../../../scripts/deploy.sh', import.meta.url));
const STAND_INS = ['npm', 'npx', 'node', 'rsync', 'ssh', 'scp', 'curl', 'git', 'systemctl'];
const NOWHERE = { TARGET: 'nobody@host.invalid', REMOTE_DIR: '/nonexistent/app', PUBLIC_URL: 'https://host.invalid' };

/** The likely ways, not every way, to reach a real command although PATH holds only stand-ins. */
const WAYS_OUT = [
  /PATH/, /\bcommand\b/, /\bbuiltin\b/, /\beval\b/, /\bexec\b/, /\benv\b/, /\balias\b/, /~/, /\bHOME\b/, /`/,
  /(^|[;&|({!]|\b(then|do|else)\b)\s*(source|\.)\s/m, // reading another file
  /(^|[^\w.$}])\/(usr|bin|sbin|opt|home|root|Users|etc|var|tmp|private)\b/m, // an absolute path
  /(^|[\s;&|(])(ba|z|da)?sh\s+-/m, // a shell with options of its own
];

function harmlessCopy(script: string): string {
  let text = script;
  for (const [name, value] of Object.entries(NOWHERE)) {
    const line = new RegExp(`^${name}="[^"$]*"$`, 'gm');
    if ((text.match(line) ?? []).length !== 1) throw new Error(`deploy.sh: expected one plain ${name}= line`);
    text = text.replace(line, () => `${name}="${value}"`);
    if ((text.match(new RegExp(`\\b${name}=`, 'g')) ?? []).length !== 1) throw new Error(`deploy.sh sets ${name} twice`);
  }
  const code = text.replace(/^#.*$/gm, '').replace(/^\s+#.*$/gm, '');
  if (/@(?!host\.invalid\b)[\w-]+\.|\b\d{1,3}(\.\d{1,3}){3}\b|https?:\/\/(?!host\.invalid\b)/.test(code)) {
    throw new Error('deploy.sh: an address is left that is not one of the three');
  }
  // ".env" in what it says and leaves out of the copy is not the env command.
  const way = WAYS_OUT.find(w => w.test(code.replaceAll('.env', '')));
  if (way) throw new Error(`deploy.sh could get past the stand-ins: ${way}`);
  return text;
}

let dir: string;
let calls: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-test-')));
  calls = join(dir, 'calls');
  for (const d of ['bin', 'scripts', 'server', 'client']) mkdirSync(join(dir, d));
  for (const name of STAND_INS) {
    const file = join(dir, 'bin', name);
    writeFileSync(file, `#!/bin/bash\necho "${name} $* (in \${PWD##*/})" >> "${calls}"\nexit 1\n`);
    chmodSync(file, 0o755);
  }
  // The one real command the script needs before its first step.
  symlinkSync('/usr/bin/dirname', join(dir, 'bin', 'dirname'));
  writeFileSync(join(dir, 'scripts', 'deploy.sh'), harmlessCopy(readFileSync(DEPLOY, 'utf8')));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Bash with nothing of this machine's in it: no startup files, no input, the stand-ins as its PATH. */
function bash(args: string[]) {
  return spawnSync('/bin/bash', ['--noprofile', '--norc', ...args], {
    cwd: dir,
    env: { PATH: join(dir, 'bin'), HOME: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 10_000,
  });
}

function deploy(...args: string[]) {
  // Before the script: every name resolves to its stand-in, or nothing runs.
  const found = bash(['-c', `type -P ${STAND_INS.join(' ')}`]);
  expect(found.stdout.trim().split('\n')).toEqual(STAND_INS.map(name => join(dir, 'bin', name)));

  const run = bash([join(dir, 'scripts', 'deploy.sh'), ...args]);
  return { status: run.status, said: run.stderr, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

describe('scripts/deploy.sh', () => {
  it.each([
    [[]], [['--help']], [['--no-restart']], [['live']], [['']], [['--live', '--dry-run']], [['--dry-run', '--live']],
  ])('with %j says what it would do and where, and does none of it', args => {
    const run = deploy(...args);
    expect(run.calls).toEqual([]);
    expect(run.status).toBe(2);
    expect(run.said).toContain('Nothing done.');
    expect(run.said).toContain(`replaces ${NOWHERE.REMOTE_DIR} on ${NOWHERE.TARGET} with this folder`);
    expect(run.said).toContain(NOWHERE.PUBLIC_URL);
    expect(run.said).toContain('usage: bash scripts/deploy.sh --live');
  });

  it('with --live starts with the server build, and stops when that fails', () => {
    const run = deploy('--live');
    expect(run.calls).toEqual(['npm run build (in server)']);
    expect(run.status).toBe(1);
  });
});

describe('the copy these tests run', () => {
  const real = readFileSync(DEPLOY, 'utf8');

  it.each([
    'export PATH="/opt/homebrew/bin:$PATH"', 'source ~/.nvm/nvm.sh', '. ./setup.sh', 'if true; then . ./setup.sh; fi',
    'command -p rsync a b', '/usr/bin/rsync a b', '( /usr/bin/ssh x )', 'x=$(/usr/bin/ssh x)', 'RSYNC="${RSYNC:-/usr/bin/rsync}"', '"/usr/bin/ssh" x', 'env ssh x', 'bash -l -c x',
    'ssh root@server.example ls', 'curl https://site.example/', 'TARGET="root@server.example"', 'ssh 192.0.2.7 ls',
  ])('is not made from a script with: %s', line => {
    expect(() => harmlessCopy(`${real}\n${line}\n`)).toThrow(/^deploy\.sh/);
  });
});
