import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'url';

// Stand-ins for every way out of this process. vi.mock is hoisted above all
// imports, so they are in place before the script is first loaded: a script
// that did start on load would reach these, never a real command or browser.
const out = vi.hoisted(() => ({ command: vi.fn(() => '[]'), launch: vi.fn() }));
const commands = vi.hoisted(() => () => {
  const all = {
    exec: out.command, execSync: out.command, execFile: out.command, execFileSync: out.command,
    spawn: out.command, spawnSync: out.command, fork: out.command,
  };
  return { ...all, default: all };
});
vi.mock('child_process', commands);
vi.mock('node:child_process', commands);
vi.mock('playwright', () => ({ chromium: { launch: out.launch } }));

const SCRIPT = fileURLToPath(new URL('./canary-sweep.ts', import.meta.url));
const argv = process.argv;
let said: ReturnType<typeof vi.spyOn>;

/** Load the script afresh; its `main`, only once the stand-ins are known to be in place. */
async function load(): Promise<(argv: string[]) => Promise<void>> {
  const cp = await import('child_process');
  if (cp.execFileSync !== (out.command as unknown)) throw new Error('the stand-in is not in place');
  vi.resetModules();
  return (await import('./canary-sweep.js')).main;
}

beforeEach(() => {
  out.command.mockClear();
  out.launch.mockClear();
  said = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('the canary sweep script', () => {
  it('does nothing when it is only loaded', async () => {
    await load();
    expect(out.command).not.toHaveBeenCalled();
    expect(out.launch).not.toHaveBeenCalled();
    expect(said).not.toHaveBeenCalled();
  });

  it('started directly without arguments, says how to use it and stops', async () => {
    process.argv = [argv[0], SCRIPT];
    await load();
    await vi.waitFor(() => expect(said).toHaveBeenCalledWith(expect.stringContaining('--from-server')));
    expect(process.exitCode).toBe(1);
    expect(out.command).not.toHaveBeenCalled();
    expect(out.launch).not.toHaveBeenCalled();
  });

  it.each([[['--from']], [['server']], [['--help']]])('reads nothing from the server for %j', async args => {
    const main = await load();
    await main(args);
    expect(process.exitCode).toBe(1);
    expect(out.command).not.toHaveBeenCalled();
    expect(out.launch).not.toHaveBeenCalled();
  });

  it('reads from the server when told to', async () => {
    const main = await load();
    // The stand-in answers with no links, so it stops there.
    await expect(main(['--from-server'])).rejects.toThrow('exit 1');
    expect(out.command).toHaveBeenCalledTimes(1);
    expect(out.command).toHaveBeenCalledWith('ssh', expect.any(Array), expect.any(Object));
    expect(said).toHaveBeenCalledWith('No URLs to sweep.');
    expect(out.launch).not.toHaveBeenCalled();
  });
});
