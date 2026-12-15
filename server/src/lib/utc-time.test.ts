import { describe, it, expect } from 'vitest';
import { utcTimePassed } from './utc-time.js';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');

describe('utcTimePassed', () => {
  it.each([
    ['toISOString', '2026-06-15T11:59:59.000Z', '2026-06-15T12:00:01.000Z'],
    ['ISO without Z (the invite default)', '2026-06-15T11:59:59.000', '2026-06-15T12:00:01.000'],
    ['SQLite datetime', '2026-06-15 11:59:59', '2026-06-15 12:00:01'],
    ['explicit offset', '2026-06-15T13:59:59+02:00', '2026-06-15T14:00:01+02:00'],
    ['bare date (midnight UTC)', '2026-06-15', '2026-06-16'],
  ])('reads %s as UTC', (_label, past, future) => {
    expect(utcTimePassed(past, NOW)).toBe(true);
    expect(utcTimePassed(future, NOW)).toBe(false);
  });

  it('counts the exact moment as passed', () => {
    expect(utcTimePassed('2026-06-15T12:00:00.000Z', NOW)).toBe(true);
  });

  it.each(['', 'never', 'next week', '2026-13-45', '9999-99-99T99:99:99Z'])(
    'treats unreadable %j as expired',
    value => expect(utcTimePassed(value, NOW)).toBe(true),
  );
});
