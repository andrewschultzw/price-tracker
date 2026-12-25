import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'url';

// Stand-ins for the paid AI call and the database, in place before the script
// is first loaded (vi.mock is hoisted above all imports).
const out = vi.hoisted(() => ({ generate: vi.fn(), migrate: vi.fn() }));
vi.mock('../ai/generators.js', () => ({ generateSummaryForTracker: out.generate }));
vi.mock('../db/migrations.js', () => ({ runMigrations: out.migrate }));
vi.mock('../db/queries.js', () => ({ getTrackerById: () => ({ ai_summary: 'Made up.' }) }));
vi.mock('../db/advice.js', () => ({ getAdvice: () => new Map() }));
vi.mock('../crypto/settings-crypto.js', () => ({ initSettingsCrypto: vi.fn() }));

const SCRIPT = fileURLToPath(new URL('./ai-smoke.ts', import.meta.url));
const argv = process.argv;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  // Everything it needs to go ahead, so only how it was started decides.
  vi.stubEnv('AI_ENABLED', 'true');
  vi.stubEnv('ANTHROPIC_API_KEY', 'made-up');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('does nothing when it is only loaded', async () => {
  process.argv = [argv[0], '/somewhere/else.js', '7'];
  await import('./ai-smoke.js');
  expect(out.migrate).not.toHaveBeenCalled();
  expect(out.generate).not.toHaveBeenCalled();
});

it('runs when started directly', async () => {
  process.argv = [argv[0], SCRIPT, '7'];
  await import('./ai-smoke.js');
  await vi.waitFor(() => expect(out.generate).toHaveBeenCalledWith(7));
});
