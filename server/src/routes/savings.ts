import { Router, Request, Response } from 'express';
import { getSavingsSummary } from '../db/queries.js';

/**
 * What everyone here has saved together: the footer line and the /savings
 * page. For signed-in users only (app.ts mounts it behind the sign-in).
 * Totals only: no product names, stores or links, since it adds up every
 * user's purchases.
 */
const router = Router();

router.get('/', (_req: Request, res: Response) => {
  // No copy may outlive the sign-in, in the browser or anywhere between.
  res.set('Cache-Control', 'private, no-store');
  res.json(getSavingsSummary());
});

export default router;
