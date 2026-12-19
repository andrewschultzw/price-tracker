import { describe, it, expect } from 'vitest';
import express from 'express';
import { createApp } from './app.js';
import { rememberRequest } from './lib/crash-handlers.js';
import { asyncRoute } from './lib/http-errors.js';

type Layer = { handle: unknown; name?: string; route?: { path: string; stack: Layer[] } };
type Handle = { constructor?: { name?: string }; stack?: Layer[]; name?: string; resetKey?: unknown };

const stackOf = (app: express.Express) => (app as unknown as { _router: { stack: Layer[] } })._router.stack;

/**
 * Every handler and middleware in the stack, routers and routes included,
 * however it was written or passed, with a label to find it by. Not walked
 * (the app has neither today): a mounted Express sub-app, and
 * router.param callbacks.
 */
function walk(stack: Layer[], where = ''): { where: string; handle: Handle }[] {
  return stack.flatMap(layer => {
    if (layer.route) return walk(layer.route.stack, `${where}${layer.route.path}`);
    const handle = layer.handle as Handle;
    if (Array.isArray(handle?.stack)) return walk(handle.stack, `${where} >`);
    return [{ where: `${where} ${handle?.name || '(anonymous)'}`, handle }];
  });
}

/**
 * A native async function in the stack is one that wasn't wrapped in
 * asyncRoute: Express 4 doesn't catch its rejection, so a throw after an
 * await is an unhandled rejection, and the process exits.
 * express-rate-limit's middleware is async but catches its own errors and
 * passes them to next (it carries resetKey).
 */
function unwrappedAsync(stack: Layer[]): string[] {
  return walk(stack)
    .filter(({ handle }) => handle?.constructor?.name === 'AsyncFunction')
    .filter(({ handle }) => typeof handle.resetKey !== 'function')
    .map(({ where }) => where);
}

describe('the app', () => {
  const app = createApp();
  const stack = stackOf(app);

  it('has no async handler or middleware outside asyncRoute, at any depth', () => {
    expect(walk(stack).length).toBeGreaterThan(150);
    expect(unwrappedAsync(stack)).toEqual([]);
  });

  it('the walk finds an unwrapped one, in a route, a router or as middleware (it is not vacuous)', () => {
    const probe = express();
    const router = express.Router();
    router.post('/x', async (_req, res) => { res.end(); });
    probe.use('/r', router);
    probe.get('/ok', asyncRoute(async (_req, res) => { res.end(); }));
    probe.use(async (_req: express.Request, _res: express.Response, next: express.NextFunction) => next());
    expect(unwrappedAsync(stackOf(probe))).toHaveLength(2);
  });

  it('remembers each request first, before any other middleware or route', () => {
    // Express adds its own two (query, expressInit) when the app is made.
    const own = stack.filter(l => !['query', 'expressInit'].includes(l.name ?? ''));
    expect(own[0].handle).toBe(rememberRequest);
  });
});
