import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { getTrackerById } from '../db/queries.js';
import {
  getIntentByToken,
  approveIntent,
  resolveIntentPurchased,
  resolveIntentNotCompleted,
} from '../db/purchase-intents.js';
import { buildAmazonBuyUrl } from '../lib/buy-arm.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

export const buyRouter = Router();

/**
 * Resolve the intent by token and verify the logged-in user owns its tracker.
 * Returns null in any failure case — callers always return 404, never revealing
 * whether the token exists.
 */
function ownedIntent(token: string, userId: number) {
  const intent = getIntentByToken(token);
  if (!intent) return null;
  const tracker = getTrackerById(intent.tracker_id, userId);
  if (!tracker) return null;
  return { intent, tracker };
}

// GET /api/buy/:token — order summary for the Buy Confirmation page.
// buyUrl is only populated once the intent is 'approved'.
buyRouter.get('/:token', (req: Request, res: Response) => {
  const found = ownedIntent(String(req.params.token), req.user!.userId);
  if (!found) return res.status(404).json({ error: 'not found' });
  const { intent, tracker } = found;
  res.json({
    intent: {
      status: intent.status,
      asin: intent.asin,
      price_at_arm: intent.price_at_arm,
      threshold_at_arm: intent.threshold_at_arm,
      quantity: intent.quantity,
      expires_at: intent.expires_at,
    },
    tracker: { id: tracker.id, name: tracker.name },
    buyUrl:
      intent.status === 'approved'
        ? buildAmazonBuyUrl(intent.asin, config.amazonAffiliateTag)
        : null,
  });
});

// POST /api/buy/:token/approve — armed -> approved; returns the buy URL so
// the client can open the Amazon product page for the user to complete checkout.
buyRouter.post('/:token/approve', (req: Request, res: Response) => {
  const found = ownedIntent(String(req.params.token), req.user!.userId);
  if (!found) return res.status(404).json({ error: 'not found' });
  if (!['armed', 'approved'].includes(found.intent.status)) {
    return res.status(409).json({ error: `cannot approve a ${found.intent.status} intent` });
  }
  try {
    const intent = approveIntent(found.intent.id);
    res.json({ buyUrl: buildAmazonBuyUrl(intent.asin, config.amazonAffiliateTag) });
  } catch (err) {
    // Never the token: it is the page's bearer capability.
    // TODO(debt): a fault that isn't the state gate also answers 409 (tasks/todo.md).
    logger.warn(
      { err, intent_id: found.intent.id, tracker_id: found.intent.tracker_id },
      'buy: approve failed; answered 409 (usually the intent changed meanwhile)',
    );
    return res.status(409).json({ error: 'intent state changed; please reload' });
  }
});

// purchase_price: what the owner paid, per unit, as every purchase records
// it; without one, the price the intent armed at. Dollars: only amazon.com
// sellers arm (#154); a regional arm would need the store's currency here.
const resolveSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('purchased'),
    // Rounded to the cent, as the page sends it.
    purchase_price: z.number().finite().nonnegative().max(1_000_000)
      .transform(p => Math.round(p * 100) / 100).optional(),
  }).strict(),
  z.object({ outcome: z.literal('not_completed') }).strict(),
]);

// POST /api/buy/:token/resolve — close the loop after the user completes (or
// abandons) native Amazon checkout.
buyRouter.post('/:token/resolve', (req: Request, res: Response) => {
  const found = ownedIntent(String(req.params.token), req.user!.userId);
  if (!found) return res.status(404).json({ error: 'not found' });
  // TODO(debt): an expired intent the sweep hasn't reached yet still resolves, and
  // approves (tasks/todo.md).
  if (found.intent.status !== 'approved') {
    return res.status(409).json({ error: `cannot resolve a ${found.intent.status} intent` });
  }
  const parsed = resolveSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid body' });

  try {
    if (parsed.data.outcome === 'purchased') {
      const { intent, purchase } = resolveIntentPurchased(found.intent.id, parsed.data.purchase_price);
      return res.json({ intent: { status: intent.status }, purchase });
    }
    const intent = resolveIntentNotCompleted(found.intent.id);
    res.json({ intent: { status: intent.status } });
  } catch (err) {
    // Never the token: it is the page's bearer capability.
    // TODO(debt): a fault that isn't the state gate also answers 409 (tasks/todo.md).
    logger.warn(
      { err, intent_id: found.intent.id, tracker_id: found.intent.tracker_id, outcome: parsed.data.outcome },
      'buy: resolve failed; answered 409 (usually the intent changed meanwhile)',
    );
    return res.status(409).json({ error: 'intent state changed; please reload' });
  }
});
