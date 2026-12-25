import { Router, Request, Response } from 'express';
import { z } from 'zod';
import {
  getTrackerById,
  listPurchases,
  getPurchase,
  updatePurchase,
  deletePurchase,
  getTrackerUrlById,
} from '../db/queries.js';
import { recordPurchase } from '../db/purchase-intents.js';
import { ownerView } from './owner-view.js';

// Two routers in one file — the tracker-scoped POST lives at
// /api/trackers/:id/purchases and the rest live at /api/purchases/*.
// Both are mounted with authMiddleware in app.ts.

export const trackerPurchasesRouter = Router();
export const purchasesRouter = Router();

/**
 * A purchase may name only a seller of its own tracker (or none). The
 * purchase list shows that seller's URL, so any other seller id is treated
 * as not found, the same as one that doesn't exist.
 */
function sellerAllowed(sellerId: number | null | undefined, trackerId: number): boolean {
  if (sellerId === null || sellerId === undefined) return true;
  return getTrackerUrlById(sellerId)?.tracker_id === trackerId;
}

const createSchema = z.object({
  purchase_price: z.number().nonnegative().optional(),
  quantity: z.number().int().min(1).optional(),
  purchased_at: z.string().datetime().optional(),
  tracker_url_id: z.number().int().nullable().optional(),
  keep_watching: z.boolean().optional(),
});

// POST /api/trackers/:id/purchases — log a purchase against a tracker.
trackerPurchasesRouter.post('/:id/purchases', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const trackerId = Number(req.params.id);
  if (!Number.isFinite(trackerId)) {
    return res.status(404).json({ error: 'tracker not found' });
  }
  const tracker = getTrackerById(trackerId, userId);
  if (!tracker) {
    return res.status(404).json({ error: 'tracker not found' });
  }

  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'invalid body', details: parsed.error.format() });
  }

  if (!sellerAllowed(parsed.data.tracker_url_id, trackerId)) {
    return res.status(404).json({ error: 'seller not found' });
  }

  const purchasePrice = parsed.data.purchase_price ?? tracker.last_price;
  if (purchasePrice == null) {
    return res
      .status(400)
      .json({ error: 'purchase_price required when tracker has no last_price' });
  }

  const purchase = recordPurchase(
    trackerId,
    {
      purchase_price: purchasePrice,
      quantity: parsed.data.quantity,
      purchased_at: parsed.data.purchased_at,
      tracker_url_id: parsed.data.tracker_url_id ?? null,
    },
    { keep_watching: parsed.data.keep_watching === true },
  );

  const updatedTracker = getTrackerById(trackerId, userId)!;
  res.status(201).json({ purchase, tracker: ownerView(updatedTracker) });
});

// GET /api/purchases — paged list of the current user's purchases,
// newest-first. limit is clamped to [1, 500]; default 50.
purchasesRouter.get('/', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 500);
  const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);
  res.json(listPurchases({ user_id: userId, limit, offset }));
});

const patchSchema = z.object({
  purchase_price: z.number().nonnegative().optional(),
  quantity: z.number().int().min(1).optional(),
  purchased_at: z.string().datetime().optional(),
  tracker_url_id: z.number().int().nullable().optional(),
});

// PATCH /api/purchases/:id — partial edit. Cross-user access returns
// 404 (not 403) so we don't reveal whether a purchase id exists.
purchasesRouter.patch('/:id', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(404).json({ error: 'purchase not found' });
  }
  const existing = getPurchase(id);
  if (!existing) {
    return res.status(404).json({ error: 'purchase not found' });
  }
  const tracker = getTrackerById(existing.tracker_id, userId);
  if (!tracker) {
    return res.status(404).json({ error: 'purchase not found' });
  }
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'invalid body', details: parsed.error.format() });
  }
  if (!sellerAllowed(parsed.data.tracker_url_id, existing.tracker_id)) {
    return res.status(404).json({ error: 'seller not found' });
  }
  const updated = updatePurchase(id, parsed.data);
  res.json({ purchase: updated });
});

// DELETE /api/purchases/:id — removes the purchase. The queries-layer
// deletePurchase() handles auto-reactivation: if this was the only
// purchase on a 'purchased' tracker, the tracker flips back to 'active'
// so the scheduler picks it up again. We return the tracker post-delete
// so the client can update its local state without a refetch.
purchasesRouter.delete('/:id', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(404).json({ error: 'purchase not found' });
  }
  const existing = getPurchase(id);
  if (!existing) {
    return res.status(404).json({ error: 'purchase not found' });
  }
  const tracker = getTrackerById(existing.tracker_id, userId);
  if (!tracker) {
    return res.status(404).json({ error: 'purchase not found' });
  }
  deletePurchase(id);
  const updatedTracker = getTrackerById(existing.tracker_id, userId)!;
  res.json({ ok: true, tracker: ownerView(updatedTracker) });
});
