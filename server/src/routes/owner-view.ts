import { withAdvice } from '../db/advice.js';
import { withPriceSource } from '../db/counting.js';
import { picturesOf } from '../db/pictures.js';
import { withProblems } from '../db/problems.js';
import type { Tracker } from '../db/queries.js';
import { tagsOf } from '../db/tags.js';
import { affiliateTrackers } from '../lib/serialize-affiliate.js';

/**
 * Items as their owner sees them: today's advice, what is wrong with each, its
 * picture (for GET /api/pictures/:id; null without one), their own tags, and
 * affiliate links.
 * Every answer the pages keep as an item goes through here: a field one of
 * them left out would vanish from the page.
 */
export function ownerViews(trackers: Tracker[]): (Tracker & { picture_id: string | null; tags: string[] })[] {
  const ids = trackers.map(t => t.id);
  const pictures = picturesOf(ids);
  const tags = tagsOf(ids);
  return affiliateTrackers(
    withProblems(withPriceSource(withAdvice(trackers))).map(t => ({ ...t, picture_id: pictures.get(t.id) ?? null, tags: tags.get(t.id) ?? [] })),
  );
}

export const ownerView = (tracker: Tracker) => ownerViews([tracker])[0];
