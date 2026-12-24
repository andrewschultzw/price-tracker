/** The most points per seller a chart gets before its history is thinned. */
export const CHART_POINTS_PER_SELLER = 400;
/** The newest readings are never thinned: the page also lists them one by one. */
export const NEWEST_KEPT = 50;

interface Reading {
  price: number;
  scraped_at: string;
  seller_url: string | null;
  /** The store that took its store's place: one line on the chart with that one. */
  replaced_by_url?: string | null;
}

/**
 * A price history small enough to draw quickly, however many years it covers.
 * `rows` are oldest first, and stay so.
 *
 * A seller with more than CHART_POINTS_PER_SELLER readings has its time span
 * cut into equal slices, and keeps the lowest and the highest reading of each,
 * plus its first and last. So every dip, spike and record stays on the chart,
 * at the time it happened, and only repeats in between go. Every point is a
 * real reading, never an average.
 */
export function thinHistory<T extends Reading>(rows: T[]): T[] {
  if (rows.length <= CHART_POINTS_PER_SELLER) return rows;

  const bySeller = new Map<string | null, number[]>();
  rows.forEach((row, i) => {
    const seller = row.seller_url ?? row.replaced_by_url ?? null;
    const seen = bySeller.get(seller);
    if (seen) seen.push(i);
    else bySeller.set(seller, [i]);
  });

  const keep = new Set<number>();
  for (let i = Math.max(0, rows.length - NEWEST_KEPT); i < rows.length; i++) keep.add(i);

  for (const indexes of bySeller.values()) {
    if (indexes.length <= CHART_POINTS_PER_SELLER) {
      for (const i of indexes) keep.add(i);
      continue;
    }
    const first = indexes[0];
    const last = indexes[indexes.length - 1];
    keep.add(first).add(last);
    const start = time(rows[first]);
    const slices = CHART_POINTS_PER_SELLER / 2;
    const width = (time(rows[last]) - start) / slices || 1;
    const extremes = new Map<number, { low: number; high: number }>();
    for (const i of indexes) {
      const slice = Math.min(slices - 1, Math.floor((time(rows[i]) - start) / width));
      const seen = extremes.get(slice);
      if (!seen) extremes.set(slice, { low: i, high: i });
      else {
        if (rows[i].price < rows[seen.low].price) seen.low = i;
        if (rows[i].price > rows[seen.high].price) seen.high = i;
      }
    }
    for (const { low, high } of extremes.values()) keep.add(low).add(high);
  }

  return rows.filter((_, i) => keep.has(i));
}

/** SQLite's "2026-01-02 14:00:00" is UTC. */
function time(row: Reading): number {
  return Date.parse(row.scraped_at.includes('T') ? row.scraped_at : `${row.scraped_at.replace(' ', 'T')}Z`);
}
