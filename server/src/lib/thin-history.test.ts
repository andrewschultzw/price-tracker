import { describe, expect, it } from 'vitest';
import { CHART_POINTS_PER_SELLER, NEWEST_KEPT, thinHistory } from './thin-history.js';

const A = 'https://shop.example/kettle';
const B = 'https://store.example/kettle';
const at = (minutes: number) => new Date(Date.UTC(2024, 0, 1) + minutes * 60000).toISOString().slice(0, 19).replace('T', ' ');
/** One reading every `every` minutes. */
const history = (n: number, price: (i: number) => number, seller: string | null = A, every = 60) =>
  Array.from({ length: n }, (_, i) => ({ id: i, price: price(i), scraped_at: at(i * every), seller_url: seller }));

describe('thinHistory', () => {
  it('leaves a short history as it is', () => {
    const rows = history(CHART_POINTS_PER_SELLER, i => i);
    expect(thinHistory(rows)).toBe(rows);
    expect(thinHistory([])).toEqual([]);
  });

  it('three years of hourly readings become a few hundred, oldest first, ends kept', () => {
    const rows = history(3 * 365 * 24, i => 50 + (i % 7));
    const thin = thinHistory(rows);
    expect(thin.length).toBeLessThanOrEqual(CHART_POINTS_PER_SELLER + NEWEST_KEPT + 2);
    expect(thin[0]).toBe(rows[0]);
    expect(thin.at(-1)).toBe(rows.at(-1));
    expect(thin.map(r => r.id)).toEqual(thin.map(r => r.id).toSorted((a, b) => a - b));
  });

  it('keeps every one-reading dip and spike, as real readings', () => {
    const rows = history(20000, i => (i === 7777 ? 9 : i === 12345 ? 99 : 50));
    const thin = thinHistory(rows);
    expect(thin).toContain(rows[7777]);
    expect(thin).toContain(rows[12345]);
    expect(thin.every(r => rows[r.id] === r)).toBe(true);
  });

  it('keeps the newest readings one by one', () => {
    const rows = history(5000, () => 50);
    expect(thinHistory(rows).slice(-NEWEST_KEPT)).toEqual(rows.slice(-NEWEST_KEPT));
  });

  it("thins each seller by itself: a rarely read one keeps all of its readings", () => {
    const busy = history(5000, i => 50 + (i % 3));
    const rare = history(30, () => 70, B, 9000).map(r => ({ ...r, id: r.id + 100000 }));
    const rows = [...busy, ...rare].sort((x, y) => x.scraped_at.localeCompare(y.scraped_at));
    const thin = thinHistory(rows);
    expect(thin.filter(r => r.seller_url === B)).toHaveLength(30);
    expect(thin.length).toBeLessThan(600);
  });

  it('thins two busy sellers, and readings with none, each by its own lows and highs', () => {
    const rows = [[A, 0], [B, 100000], [null, 200000]].flatMap(([seller, offset]) =>
      history(5000, i => (i === 1234 ? 9 : i === 2345 ? 99 : 50), seller as string | null).map(r => ({ ...r, id: r.id + Number(offset) })),
    ).sort((x, y) => x.scraped_at.localeCompare(y.scraped_at));
    const thin = thinHistory(rows);
    for (const seller of [A, B, null]) {
      const own = thin.filter(r => r.seller_url === seller);
      expect(own.length).toBeLessThanOrEqual(CHART_POINTS_PER_SELLER + NEWEST_KEPT + 2);
      expect(own.filter(r => r.price !== 50).map(r => r.price)).toEqual([9, 99]);
    }
  });

  it('copes with readings that all share one moment', () => {
    const rows = history(1000, i => i, A, 0);
    const thin = thinHistory(rows);
    expect(thin).toContain(rows[0]);
    expect(thin).toContain(rows[999]);
    expect(thin.length).toBeLessThan(100);
  });

  it("readings from before a link change are thinned with their store's, as the one line they are drawn as", () => {
    const NOW = 'https://b.example/lamp';
    const row = (i: number, more: object) => ({ id: i, price: 50, scraped_at: at(i), seller_url: null as string | null, ...more });
    const before = Array.from({ length: 600 }, (_, i) => row(i, { replaced_by_url: NOW }));
    const own = Array.from({ length: 600 }, (_, i) => row(600 + i, { seller_url: NOW }));
    // A flat line keeps one point of each of its 200 slices, and the newest 50: two lines would keep 400.
    expect(thinHistory([...before, ...own]).length).toBeLessThanOrEqual(260);
  });
});
