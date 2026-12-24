import { describe, it, expect } from 'vitest';
import { isoMinuteCeil } from './instant-text.js';

describe('instant-text', () => {
  it('isoMinuteCeil rounds up to the minute, without milliseconds', () => {
    expect(isoMinuteCeil(Date.UTC(2026, 0, 2, 15, 41, 20, 500))).toBe('2026-01-02T15:42:00Z');
    expect(isoMinuteCeil(Date.UTC(2026, 0, 2, 9, 5, 0))).toBe('2026-01-02T09:05:00Z');
  });
});
