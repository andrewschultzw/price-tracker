import { describe, it, expect } from 'vitest';
import { isoMinuteCeil, utcTimesInText } from './instant-text.js';

describe('instant-text', () => {
  it('isoMinuteCeil rounds up to the minute, without milliseconds', () => {
    expect(isoMinuteCeil(Date.UTC(2026, 0, 2, 15, 41, 20, 500))).toBe('2026-01-02T15:42:00Z');
    expect(isoMinuteCeil(Date.UTC(2026, 0, 2, 9, 5, 0))).toBe('2026-01-02T09:05:00Z');
  });

  it('utcTimesInText turns embedded instants into HH:MM UTC and leaves other text alone', () => {
    expect(utcTimesInText("we'll retry after 2026-01-02T15:42:00Z.")).toBe("we'll retry after 15:42 UTC.");
    expect(utcTimesInText('a 2026-01-02T09:05Z b 2026-01-02T23:59:00.000Z')).toBe('a 09:05 UTC b 23:59 UTC');
    expect(utcTimesInText('HTTP 404 from https://shop.example/p/2026')).toBe('HTTP 404 from https://shop.example/p/2026');
    const inUrl = 'Failed to load https://shop.example/p?since=2026-01-02T15:42:00Z: timeout';
    expect(utcTimesInText(inUrl)).toBe(inUrl);
  });
});
