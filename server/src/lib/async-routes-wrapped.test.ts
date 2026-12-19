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

/**
 * The line of each anonymous async function in the text (an arrow or
 * `async function (`, whatever its first parameter is called, destructured
 * or not) that isn't the argument of asyncRoute(. Route files have no other
 * anonymous async functions, so any match is a handler to wrap. A named
 * handler passed by reference (`router.get('/x', handleX)`) isn't caught.
 */
function unwrappedLines(text: string): number[] {
  return [...text.matchAll(/async\s*(?:function\s*)?\(\s*(?:\{|\w+\s*[:,)])/g)]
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
    const text = [
      "router.get('/y', asyncRoute(async (req: Request, res: Response) => {}));",
      "router.post('/x', async (req, res) => { await f(); });",
      "router.post('/x', async function (request, res) { await f(); });",
      "router.post('/x', async ({ body }, res) => { await f(); });",
      "router.use(async (r: Request, _res, next) => { await f(); next(); });",
    ].join('\n');
    expect(unwrappedLines(text)).toEqual([2, 3, 4, 5]);
  });
});
