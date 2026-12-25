import { Router, Request, Response } from 'express';
import {
  getPublicWishlistByToken,
  getUserByWishlistToken,
  isTrackerInUsersWishlist,
  createWishlistClaim,
  deleteWishlistClaim,
} from '../db/queries.js';
import { logger } from '../logger.js';
import { affiliateUrl } from '../lib/serialize-affiliate.js';
import { stripPersonalIds } from '../lib/normalize-url.js';
import { authenticateAccessToken } from '../auth/middleware.js';

/**
 * Token-gated wishlist routes for gift-givers. No sign-in needed: these
 * endpoints are intentionally exposed to anyone with the share token. See
 * spec: docs/superpowers/specs/2026-05-07-wishlist-mode-design.md.
 *
 * Privacy invariants:
 *   - threshold_price is NEVER returned (private to the owner).
 *   - 404 on token mismatch / wrong claim token — no existence leaks.
 *   - claim status IS returned so multiple gift-givers don't double-buy,
 *     except to the signed-in owner: their answers leave claims out and are
 *     the same whether or not anything is claimed.
 *   - item links drop the owner's ad-click and email-subscriber ids
 *     (stripPersonalIds) but keep their affiliate ids, on purpose: a gift
 *     bought through the share link should still credit the owner.
 */

const router = Router();

/**
 * Sent by the page when it knows the browser is signed in (client api.ts,
 * wishlistFetch). The access cookie is gone once it runs out, so without
 * this a signed-in browser whose cookie just ran out looks like a guest.
 */
const SIGNED_IN_HEADER = 'x-signed-in';

/**
 * Who is asking: a signed-in user's id, null for a guest, or undefined when
 * a 401 has been sent because the request comes with a sign-in that isn't
 * live (the page renews it and asks again). Called before anything is read
 * or written. A user who must change their password still counts as signed
 * in here.
 */
function viewerId(req: Request, res: Response): number | null | undefined {
  const cookie: unknown = req.cookies?.access_token;
  const auth = typeof cookie === 'string' && cookie ? authenticateAccessToken(cookie) : null;
  if (auth) return auth.user.userId;
  if (!cookie && !req.header(SIGNED_IN_HEADER)) return null;
  res.status(401).json({ error: 'Your sign-in has run out. Sign in again to open this list.' });
  return undefined;
}

/** The owner's one answer to claiming or undoing a claim, whatever the item. */
function refuseOwner(res: Response): void {
  res.status(403).json({ error: "This is your own list, so you can't claim from it.", code: 'own_wishlist' });
}

// The answer depends on who asks, and the address doesn't say who: nothing
// may keep one and hand it to someone else, or to the same browser after it
// has signed in.
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

router.get('/:token', (req: Request, res: Response) => {
  const viewer = viewerId(req, res);
  if (viewer === undefined) return;
  // Express params are typed as `string | string[]`; coerce defensively to
  // satisfy the type checker (URL routing never produces arrays here).
  const token = String(req.params.token ?? '');
  const data = getPublicWishlistByToken(token, viewer);
  if (!data) {
    res.status(404).json({ error: 'Wishlist not found' });
    return;
  }
  res.json({
    display_name: data.share_display_name_on ? data.display_name : null,
    ...(data.own_list && { own_list: true }),
    items: data.items.map(item => ({ ...item, url: item.url && affiliateUrl(stripPersonalIds(item.url)) })),
  });
});

router.post('/:token/claim/:tracker_id', (req: Request, res: Response) => {
  const viewer = viewerId(req, res);
  if (viewer === undefined) return;
  const token = String(req.params.token ?? '');
  const owner = getUserByWishlistToken(token);
  if (!owner) {
    res.status(404).json({ error: 'Wishlist not found' });
    return;
  }
  // Before anything about the item: the refusal must not depend on it.
  if (viewer === owner.id) {
    refuseOwner(res);
    return;
  }
  const trackerId = Number(req.params.tracker_id);
  if (!Number.isFinite(trackerId)) {
    res.status(404).json({ error: 'Item not found' });
    return;
  }
  // Verify the tracker actually belongs to this owner's wishlist before
  // creating a claim row — prevents claiming someone else's non-wishlisted
  // tracker by guessing IDs.
  if (!isTrackerInUsersWishlist(trackerId, owner.id)) {
    res.status(404).json({ error: 'Item not found' });
    return;
  }
  const result = createWishlistClaim(trackerId);
  if ('error' in result) {
    res.status(409).json({ error: result.error });
    return;
  }
  // Not which item: the owner may be the one reading the log.
  logger.info({ owner_id: owner.id }, 'wishlist_item_claimed');
  res.status(201).json({ claim_token: result.claim_token });
});

router.delete('/:token/claim/:tracker_id', (req: Request, res: Response) => {
  const viewer = viewerId(req, res);
  if (viewer === undefined) return;
  const token = String(req.params.token ?? '');
  const owner = getUserByWishlistToken(token);
  if (!owner) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  // First, as above: also when the owner's browser holds the claim's token.
  if (viewer === owner.id) {
    refuseOwner(res);
    return;
  }
  // claim_token may arrive in the body (preferred) or in an X-Claim-Token
  // header for clients that prefer body-less DELETE.
  const claimToken =
    (req.body?.claim_token as string | undefined) ||
    (req.header('x-claim-token') as string | undefined);
  if (!claimToken) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  const trackerId = Number(req.params.tracker_id);
  if (!Number.isFinite(trackerId)) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  const ok = deleteWishlistClaim(trackerId, claimToken);
  if (!ok) {
    res.status(404).json({ error: 'Claim not found' });
    return;
  }
  logger.info({ owner_id: owner.id }, 'wishlist_claim_released');
  res.status(204).send();
});

export default router;
