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
 * The line of each async function with parameters passed inline as an
 * argument (an arrow, with or without parentheses, or a function
 * expression, named or not;
 * whatever its parameters are called) that isn't the argument of
 * asyncRoute(. Route files pass no other inline async functions, so any
 * match is a handler to wrap. Declared helpers aren't arguments, so they
 * don't match; a handler declared elsewhere and passed by reference
 * (`router.get('/x', handleX)`) isn't caught.
 */
function unwrappedLines(text: string): number[] {
  // A handler takes at least req, so `async () => …` callbacks don't match.
  return [...text.matchAll(/[(,]\s*async\s*(?:function\b\s*\w*\s*\(\s*[\w{]|\(\s*[\w{]|\w+\s*=>)/g)]
    .filter(m => !text.slice(0, m.index + 1).endsWith('asyncRoute('))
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
      "router.post('/x', async function handler(req, res) { await f(); });",
      "router.use(async req => { await f(req); });",
    ].join('\n');
    expect(unwrappedLines(text)).toEqual([2, 3, 4, 5, 6, 7]);
  });
});
