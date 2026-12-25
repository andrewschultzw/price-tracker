/**
 * Items another app adds with an app key (app-keys/adds.ts).
 *
 *   PUT    /api/app/items/:ref  { link, target?, currency? }  add it (201), or the one added before (200)
 *   GET    /api/app/items/:ref                                look it up
 *   DELETE /api/app/items/:ref                                undo it, unless its owner changed it
 *
 * By X-App-Key only (auth/appKey.ts); the user is always the key's. `ref` is
 * the other app's own name for the add. Every answer but a refusal has the
 * item's `state` and `key_works_until`; a refusal has a fixed `code` and a
 * sentence. A log line has the key's and the add's number: never the key, its
 * name, the ref, the link or the item's name.
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { addItem, lookUp, REF, repeated, undoItem, type Answer } from '../app-keys/adds.js';
import { appKeyEnds, appKeyWorks } from '../app-keys/keys.js';
import { appKeyMiddleware } from '../auth/appKey.js';
import { giveBackTry, takeTry } from '../auth/refused-keys.js';
import { config } from '../config.js';
import { currencyFor, STORE_CURRENCIES } from '../lib/currency.js';
import { asyncRoute } from '../lib/http-errors.js';
import { logger } from '../logger.js';
import { targetPrice } from './trackers.js';

export const CALLS_PER_WINDOW = 120;
export const CALLS_WINDOW_MS = 15 * 60 * 1000;

const CURRENCIES = new Set([currencyFor(null), ...Object.values(STORE_CURRENCIES)]);

const bodySchema = z.object({
  link: z.string(),
  target: targetPrice.finite().optional(),
  currency: z.string().refine(c => CURRENCIES.has(c)).optional(),
}).strict().refine(b => (b.target === undefined) === (b.currency === undefined));

const REFUSALS = {
  bad_request: [400, 'Send a link, and a target and its currency together or not at all.'],
  key: [401, 'Authentication required'],
  not_found: [404, 'Nothing was added under this ref.'],
  different_content: [409, 'This ref was already used for another link or target.'],
  touched: [409, 'The item was changed in Price Tracker since. Remove it there.'],
  link_not_allowed: [422, "That link can't be added."],
  shop_not_readable: [422, "Price Tracker can't read this shop."],
  other_currency: [422, "The target is in another currency than the shop's."],
  daily_limit: [429, 'This key has reached its limit for now.'],
  too_many_calls: [429, 'Too many requests'],
} as const;
type Code = keyof typeof REFUSALS;

function refuse(req: Request, res: Response, code: Code, retryAfterSeconds?: number): void {
  const [status, error] = REFUSALS[code];
  logger.info({ appKeyId: req.appKey?.id, method: req.method, status, code }, 'app key: call answered');
  if (retryAfterSeconds !== undefined) res.set('Retry-After', String(retryAfterSeconds));
  res.status(status).json({ error, code });
}

function send(req: Request, res: Response, answer: Answer): void {
  if ('refused' in answer) {
    refuse(req, res, answer.refused, 'retryAfterSeconds' in answer ? answer.retryAfterSeconds : undefined);
    return;
  }
  const status = answer.made ? 201 : 200;
  logger.info({ appKeyId: req.appKey!.id, add: answer.add, method: req.method, status, state: answer.item.state }, 'app key: call answered');
  const { item } = answer;
  const shown = item.state === 'added' ? (({ item_id, ...rest }) => ({ ...rest, item_url: `${config.publicUrl}/tracker/${item_id}` }))(item) : item;
  res.status(status).json({ ...shown, key_works_until: appKeyEnds(req.appKey!.id) });
}

/** The limit on calls with a key that doesn't work, around the key check. Nothing here waits. */
function keyCheck(req: Request, res: Response, next: NextFunction): void {
  const over = takeTry(req.ip);
  if (over) {
    if (over.first) logger.warn('app key: too many calls without a key that works');
    res.set('Retry-After', String(over.waitSeconds)).status(429).json({ error: REFUSALS.too_many_calls[1], code: 'too_many_calls' });
    return;
  }
  appKeyMiddleware(req, res, () => {
    giveBackTry(req.ip);
    next();
  });
}

const refOf = (req: Request): string => String(req.params.ref);

function createAppItemsRouter(): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(keyCheck);
  router.use(rateLimit({
    windowMs: CALLS_WINDOW_MS,
    limit: CALLS_PER_WINDOW,
    keyGenerator: req => String(req.appKey!.id),
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => refuse(req, res, 'too_many_calls'),
  }));
  router.use(express.json({ limit: '4kb' }));
  // A body may take its time, and the key may be removed meanwhile. From here
  // on only an add waits for anything, and it asks once more itself.
  router.use((req, res, next) => {
    if (appKeyWorks(req.appKey!.id)) next();
    else refuse(req, res, 'key');
  });

  router.param('ref', (req, res, next, ref: string) => {
    if (REF.test(ref)) next();
    else refuse(req, res, 'bad_request');
  });

  router.put('/:ref', asyncRoute(async (req, res) => {
    const body = bodySchema.safeParse(req.body);
    const content = body.success ? { link: body.data.link, target: body.data.target ?? null, currency: body.data.currency ?? null } : null;
    // First: an add that was undone stays undone, whatever is sent for it now.
    const before = repeated(req.appKey!, refOf(req), content);
    if (before) send(req, res, before);
    else if (!content) refuse(req, res, 'bad_request');
    else send(req, res, await addItem(req.appKey!, refOf(req), content));
  }));
  router.get('/:ref', (req, res) => send(req, res, lookUp(req.appKey!, refOf(req))));
  router.delete('/:ref', (req, res) => send(req, res, undoItem(req.appKey!, refOf(req))));

  // Never the app's page.
  router.use((req, res) => refuse(req, res, 'not_found'));
  // A body that can't be read. Not the app's own handler: that logs the path, which has the ref.
  router.use((err: { status?: unknown; type?: unknown }, req: Request, res: Response, next: NextFunction) => {
    if (typeof err?.status === 'number' && err.status < 500) refuse(req, res, 'bad_request');
    else next(err);
  });
  return router;
}

/** Before the app-wide body parser, so that nothing of a call is read before its key is. */
export function mountAppItems(app: express.Express): void {
  app.use('/api/app/items', createAppItemsRouter());
}
