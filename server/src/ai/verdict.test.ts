import { describe, it, expect } from 'vitest';
import { adviceWindowStart, compareDays, judgePrice } from './verdict.js';
import type { DailyMin } from '../stats/price-stats.js';

const NOW = Date.parse('2026-12-24T18:00:00Z');
const DAY_MS = 86_400_000;

/** One price per day for the last `count` days, today included; `at(0)` is today's. */
function daily(count: number, at: (daysAgo: number) => number | null): DailyMin[] {
  const out: DailyMin[] = [];
  for (let ago = count - 1; ago >= 0; ago--) {
    const price = at(ago);
    if (price === null) continue; // no reading that day
    out.push({ date: new Date(NOW - ago * DAY_MS).toISOString().slice(0, 10), price });
  }
  return out;
}

const judge = (count: number, at: (daysAgo: number) => number | null, price = at(0)!) =>
  judgePrice(price, daily(count, at), NOW, 'USD');

describe('judgePrice: price patterns', () => {
  it('a price that never moved is the usual price', () => {
    expect(judge(90, () => 45)).toEqual({
      tier: 'HOLD', reasonKey: 'at_usual', reason: "It hasn't changed in 90 days.", usualPrice: 45,
    });
  });

  it.each([
    ['23 to 20 days ago', 23, 20],
    ['30 to 20 days ago', 30, 20],
    ['60 to 40 days ago', 60, 40],
    ['80 to 50 days ago', 80, 50],
  ])('back at its usual price after a sale %s', (_when, from, to) => {
    expect(judge(90, ago => (ago <= from && ago > to ? 75 : 100))).toEqual({
      tier: 'HOLD', reasonKey: 'at_usual',
      reason: 'At its usual $100.00. It has been as low as $75.00 in 90 days.', usualPrice: 100,
    });
  });

  it('raised 40 days ago: a high price', () => {
    expect(judge(90, ago => (ago < 40 ? 200 : 150))).toEqual({
      tier: 'WAIT', reasonKey: 'above_usual', reason: '33% above its usual $150.00.', usualPrice: 150,
    });
  });

  it('raised 50 days ago: the new price is the usual one', () => {
    expect(judge(90, ago => (ago < 50 ? 200 : 150))).toMatchObject({
      tier: 'HOLD', reason: 'At its usual $200.00. It has been as low as $150.00 in 90 days.',
    });
  });

  it('a real drop: a good price', () => {
    expect(judge(90, ago => (ago < 3 ? 55 : 80))).toEqual({
      tier: 'BUY', reasonKey: 'below_usual',
      reason: '31% below its usual $80.00. Nothing lower in 90 days.', usualPrice: 80,
    });
  });

  it('a drop that has been beaten says so', () => {
    expect(judge(90, ago => (ago < 3 ? 70 : ago < 33 && ago > 30 ? 50 : 80))).toMatchObject({
      tier: 'BUY', reason: '13% below its usual $80.00. It has been as low as $50.00 in 90 days.',
    });
  });

  it('a lower price that stayed for months is the usual price', () => {
    expect(judge(90, ago => (ago < 50 ? 55 : 80))).toMatchObject({
      tier: 'HOLD', reasonKey: 'at_usual', reason: 'At its usual $55.00.',
    });
  });

  it('a slow decline: good once clearly below the middle, usual when slight', () => {
    expect(judge(90, ago => Math.round(70 + (30 * ago) / 89))).toMatchObject({
      tier: 'BUY', reason: '18% below its usual $85.00. Nothing lower in 90 days.',
    });
    expect(judge(90, ago => Math.round(94 + (6 * ago) / 89))).toMatchObject({
      tier: 'HOLD', reason: 'About its usual $97.00.',
    });
  });

  it('a few cents of noise is the usual price, at its lowest and highest alike', () => {
    const noise = (ago: number) => 19.95 + (ago % 9) / 100; // 19.95 to 20.03
    for (const price of [19.95, 19.99, 20.03]) {
      expect(judge(90, noise, price)).toMatchObject({ tier: 'HOLD', reasonKey: 'at_usual' });
    }
    expect(judge(90, noise, 19.95).reason).toBe('About its usual $19.99.');
  });

  it('half the days at each of two prices: the lower is usual, never an average it never had', () => {
    const alternating = (ago: number) => (ago % 2 === 0 ? 100 : 75);
    expect(judge(90, alternating, 75)).toMatchObject({ tier: 'HOLD', usualPrice: 75 });
    expect(judge(90, alternating, 100)).toMatchObject({ tier: 'WAIT', usualPrice: 75 });
  });

  it("writes amounts in the store's currency", () => {
    expect(judgePrice(41, daily(90, ago => (ago < 3 ? 41 : 60)), NOW, 'GBP').reason)
      .toBe('32% below its usual £60.00. Nothing lower in 90 days.');
  });
});

describe('judgePrice: exactly 5% and rounding', () => {
  const at = (price: number, usual = 100) => judgePrice(price, daily(90, ago => (ago === 0 ? price : usual)), NOW, 'USD');

  it('exactly 5% either way counts, a cent less does not', () => {
    expect(at(95)).toMatchObject({ tier: 'BUY', reason: '5% below its usual $100.00. Nothing lower in 90 days.' });
    expect(at(95.01)).toMatchObject({ tier: 'HOLD', reason: 'About its usual $100.00.' });
    expect(at(105)).toMatchObject({ tier: 'WAIT', reason: '5% above its usual $100.00.' });
    expect(at(104.99)).toMatchObject({ tier: 'HOLD', reason: 'About its usual $100.00.' });
  });

  it('floating point does not move the line', () => {
    expect(at(19.95, 21).tier).toBe('BUY'); // 21 x 0.95 = 19.95
    expect(at(22.05, 21).tier).toBe('WAIT');
    expect(at(1.14, 1.2).tier).toBe('BUY');
  });

  it('a percentage is never shown beside "Usual price", and never under 5%', () => {
    for (const usual of [0.99, 3.33, 19.99, 100, 1234.56]) {
      for (let pct = -20; pct <= 20; pct += 0.1) {
        const v = at(Math.round(usual * (100 + pct)) / 100, usual);
        const shown = /(\d+)%/.exec(v.reason);
        if (v.tier === 'HOLD') expect(shown).toBeNull();
        else expect(Number(shown![1])).toBeGreaterThanOrEqual(5);
      }
    }
  });
});

describe('judgePrice: how much history there is', () => {
  it('under 14 days, or prices on under 5 days: still gathering', () => {
    const gathering = { tier: 'HOLD', reasonKey: 'gathering_data', usualPrice: null };
    expect(judge(6, () => 45)).toEqual({ ...gathering, reason: 'Still gathering prices: 6 days so far.' });
    expect(judge(1, () => 45)).toEqual({ ...gathering, reason: 'Still gathering prices: 1 day so far.' });
    expect(judge(14, () => 45)).toMatchObject(gathering);
    expect(judge(15, () => 45)).toMatchObject({ reasonKey: 'at_usual' });
    // 60 days back, but read on only 4 of them.
    expect(judge(60, ago => (ago % 15 === 0 ? 45 : null), 45)).toMatchObject(gathering);
    expect(judgePrice(45, [], NOW, 'USD')).toMatchObject(gathering);
  });

  it('says "90 days" only with about 90 days of prices, else the real number', () => {
    expect(judge(34, () => 45).reason).toBe("It hasn't changed in 34 days of prices.");
    expect(judge(34, ago => (ago < 3 ? 55 : 80)).reason)
      .toBe('31% below its usual $80.00. Nothing lower in 34 days of prices.');
    expect(judge(84, () => 45).reason).toBe("It hasn't changed in 84 days of prices.");
    expect(judge(85, () => 45).reason).toBe("It hasn't changed in 90 days.");
  });

  it('a day without a reading is not a price', () => {
    // Watched for 90 days, read on 45 of them.
    expect(judge(90, ago => (ago % 2 === 0 ? 45 : null)).reason).toBe("It hasn't changed in 45 days of prices.");
  });

  it('prices from before the 90 days, and zero prices, count for nothing', () => {
    expect(judge(200, ago => (ago >= 90 ? 20 : 45))).toMatchObject({ reason: "It hasn't changed in 90 days." });
    expect(judge(90, ago => (ago === 7 ? 0 : 45))).toMatchObject({ reason: "It hasn't changed in 90 days." });
    expect(daily(90, () => 1)[0].date).toBe(adviceWindowStart(NOW));
  });
});

describe('compareDays', () => {
  it('ties are "same", never cheaper', () => {
    expect(compareDays(45, daily(90, () => 45), NOW)).toEqual({ days: 90, higher: 0, same: 90, lower: 0 });
  });

  it('within 1% is the same; the rest is higher or lower; the counts add up', () => {
    const days = daily(90, ago => [99, 100, 101, 80, 130][ago % 5]);
    expect(compareDays(100, days, NOW)).toEqual({ days: 90, higher: 18, same: 54, lower: 18 });
  });
});
