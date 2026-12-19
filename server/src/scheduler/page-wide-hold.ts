import { getStructuredBaselineForSeller } from '../db/queries.js';
import { PAGE_WIDE_PRICE_SOURCES } from '../lib/public-sources.js';
import { logger } from '../logger.js';

/**
 * How far a page-wide read may move from the structured baseline, either
 * way, and still count publicly: held below 0.5x or above 1.5x.
 */
export const PAGE_WIDE_HOLD_BAND = 0.5;

/**
 * Whether price is within the band of baseline, edges included. Compared in
 * whole cents: a float ratio puts some exact edges outside (15.30 / 10.20
 * is 1.5000000000000002).
 */
function withinBand(price: number, baseline: number): boolean {
  const p = Math.round(price * 100);
  const b = Math.round(baseline * 100);
  return p * 100 >= b * Math.round((1 - PAGE_WIDE_HOLD_BAND) * 100)
    && p * 100 <= b * Math.round((1 + PAGE_WIDE_HOLD_BAND) * 100);
}

/**
 * The source to record for a priced read: its strategy, or, for a page-wide
 * read held off public surfaces, the strategy with '-held' added (not a
 * public source, so no public page, history, Deals or community low counts
 * it; the owner's own views still show it).
 *
 * A page-wide read (css-patterns, regex) is held when the seller has a
 * structured baseline (its newest structured price, see
 * getStructuredBaselineForSeller) and the read is more than the band away
 * from it, either way. A store page that no longer shows the product can
 * still answer 200 with other products' prices on it; with no JSON-LD the
 * scraper can't tell, but the structured data vanishing and the price
 * jumping together is the sign. A soft-404 is stable, so a repeat of the
 * same read confirms nothing: the hold ends only when a structured read
 * sets a new baseline, or a page-wide read comes back within the band.
 * There is no count or time limit. A seller that never had a structured
 * read has no baseline and is never held.
 */
export function sourceToRecord(
  ids: { trackerId: number; trackerUrlId: number },
  strategy: string,
  price: number,
): string {
  if (!PAGE_WIDE_PRICE_SOURCES.includes(strategy)) return strategy;
  const baseline = getStructuredBaselineForSeller(ids.trackerUrlId);
  if (!baseline) return strategy;
  if (withinBand(price, baseline.price)) return strategy;
  const ratio = price / baseline.price;
  logger.info(
    {
      ...ids,
      strategy,
      ratio: Math.round(ratio * 1000) / 1000,
      // The exact figures compared: a rounded ratio can read 0.5 or 1.5.
      priceCents: Math.round(price * 100),
      baselineCents: Math.round(baseline.price * 100),
      baselineAt: baseline.scraped_at,
    },
    'page_wide_read_held: far from the seller\'s structured price; kept off public surfaces',
  );
  return `${strategy}-held`;
}
