import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readingTime, timeAxis } from './chart-axis';

const DAY = 86400000;
const t = (iso: string) => Date.parse(iso);

beforeEach(() => { vi.stubEnv('TZ', 'America/Chicago'); });
afterEach(() => { vi.unstubAllEnvs(); });

it("reads the database's times as UTC, and full ones as they are", () => {
  expect(readingTime('2026-01-02 14:00:00')).toBe(t('2026-01-02T14:00:00Z'));
  expect(readingTime('2026-01-02T14:00:00Z')).toBe(t('2026-01-02T14:00:00Z'));
});

describe('timeAxis', () => {
  const to = t('2026-06-30T18:00:00Z');

  it.each([[0.2], [0.9], [1], [1.5], [1.99], [2], [2.1], [3], [7], [30], [90], [365], [1200]])('%i days: a few marks, inside the chart, none saying the same', days => {
    const axis = timeAxis(to - days * DAY, to);
    expect(axis.domain).toEqual([to - days * DAY, to]);
    expect(axis.ticks.length).toBeGreaterThanOrEqual(2);
    expect(axis.ticks.length).toBeLessThanOrEqual(7);
    expect(axis.ticks.every(x => x >= to - days * DAY && x <= to)).toBe(true);
    const labels = axis.ticks.map(axis.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('says the date beside the hour once the chart covers a full day', () => {
    const half = timeAxis(to - DAY / 2, to);
    expect(half.label(half.ticks[0])).toMatch(/^\d+ [AP]M$/);
    const second = timeAxis(to - 1.5 * DAY, to);
    expect(second.label(second.ticks[0])).toMatch(/^[A-Z][a-z]{2} \d+, \d+ [AP]M$/);
  });

  it("three daily readings, as on the public page, are marked by date", () => {
    const from = t('2026-06-28T00:00:00Z');
    const axis = timeAxis(from, from + 2 * DAY);
    expect(axis.ticks.map(axis.label)).toEqual(['Jun 28', 'Jun 29']);
  });

  it('marks local midnights, and names the year on a long chart', () => {
    const month = timeAxis(to - 30 * DAY, to);
    expect(month.ticks.every(x => new Date(x).getHours() === 0)).toBe(true);
    expect(month.label(month.ticks[0])).toMatch(/^[A-Z][a-z]{2} \d+$/);
    const years = timeAxis(to - 800 * DAY, to);
    expect(years.label(years.ticks[0])).toMatch(/^[A-Z][a-z]{2} 20\d\d$/);
  });

  it('one reading, or two minutes apart, still has a mark', () => {
    const one = timeAxis(to, to);
    expect(one.ticks).toEqual([to]);
    expect(one.domain[0]).toBeLessThan(to);
    expect(one.domain[1]).toBeGreaterThan(to);
    const start = t('2026-06-30T18:10:00Z');
    expect(timeAxis(start, start + 120000).ticks).toEqual([start]);
  });
});
