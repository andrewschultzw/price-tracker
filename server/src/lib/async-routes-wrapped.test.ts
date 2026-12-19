import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Express 4 doesn't catch a rejected async handler: unwrapped, a throw after
// an await is an unhandled rejection, and the process exits. Every async
// request handler must go through asyncRoute (lib/http-errors.ts).
const src = resolve(import.meta.dirname, '..');
const files = [
  ...readdirSync(join(src, 'routes')).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts')).map(f => join('routes', f)),
  'index.ts',
];

/** The line of each `async (req…` handler in the text that isn't the argument of asyncRoute(. */
function unwrappedLines(text: string): number[] {
  return [...text.matchAll(/async\s*\(\s*_?req\b/g)]
    .filter(m => text.slice(Math.max(0, m.index - 'asyncRoute('.length), m.index) !== 'asyncRoute(')
    .map(m => text.slice(0, m.index).split('\n').length);
}

describe('async route handlers', () => {
  it('are all wrapped in asyncRoute', () => {
    expect(files.length).toBeGreaterThan(10);
    const found = files.flatMap(f => unwrappedLines(readFileSync(join(src, f), 'utf8')).map(n => `${f}:${n}`));
    expect(found).toEqual([]);
  });

  it('the check finds an unwrapped one (it is not vacuous)', () => {
    const text = "router.get('/y', asyncRoute(async (req, res) => {}));\nrouter.post('/x', async (req, res) => { await f(); });";
    expect(unwrappedLines(text)).toEqual([2]);
  });
});
