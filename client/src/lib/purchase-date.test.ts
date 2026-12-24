import { describe, expect, it } from 'vitest';
import { dayToSave, formatPurchaseDay, formatSavingsSince, purchaseDay, today } from './purchase-date';

const CHICAGO = 'America/Chicago';
const NEW_YORK = 'America/New_York';
const TOKYO = 'Asia/Tokyo';
// 8:30 PM on January 2 in Chicago; already January 3 in UTC.
const EVENING = new Date('2026-01-03T02:30:00Z');
const EVENING_SQL = '2026-01-03 02:30:00';

describe('the day offered and saved', () => {
  it("is the user's own day on a US evening, not the UTC one", () => {
    expect(today(EVENING, CHICAGO)).toBe('2026-01-02');
    expect(today(EVENING, TOKYO)).toBe('2026-01-03');
  });

  it('comes back as the same day in every time zone', () => {
    const saved = { purchased_at: dayToSave('2026-01-02'), created_at: EVENING_SQL };
    for (const zone of [CHICAGO, NEW_YORK, 'Pacific/Honolulu', 'UTC', 'Europe/London', TOKYO, 'Pacific/Auckland']) {
      expect(purchaseDay(saved, zone)).toBe('2026-01-02');
    }
  });

  it('is an instant the server takes, in the month of that day (the savings chart goes by its first 7 characters)', () => {
    expect(dayToSave('2026-02-01')).toBe('2026-02-01T12:00:00.000Z');
  });
});

describe('dates saved before (00:00 UTC of the picked day)', () => {
  it('show the picked day in a US zone, not the day before', () => {
    // Logged at 9 AM in Chicago, for that day and for one a week earlier.
    expect(purchaseDay({ purchased_at: '2026-01-02T00:00:00.000Z', created_at: '2026-01-02 15:00:00' }, CHICAGO)).toBe('2026-01-02');
    expect(purchaseDay({ purchased_at: '2025-12-26T00:00:00Z', created_at: '2026-01-02 15:00:00' }, CHICAGO)).toBe('2025-12-26');
  });

  it('logged on a US evening with the UTC day the form then offered: show the day it was logged', () => {
    const row = { purchased_at: '2026-01-03T00:00:00.000Z', created_at: EVENING_SQL };
    expect(purchaseDay(row, CHICAGO)).toBe('2026-01-02');
    expect(purchaseDay(row, 'UTC')).toBe('2026-01-03');
    expect(purchaseDay(row, TOKYO)).toBe('2026-01-03');
  });

  it('logged on a US evening with an earlier day picked: show the picked day', () => {
    expect(purchaseDay({ purchased_at: '2026-01-01T00:00:00.000Z', created_at: EVENING_SQL }, CHICAGO)).toBe('2026-01-01');
  });
});

describe('a moment (the Buy page records when it happened)', () => {
  it("shows as the viewer's day", () => {
    const row = { purchased_at: '2026-01-03T02:30:12.345Z', created_at: EVENING_SQL };
    expect(purchaseDay(row, CHICAGO)).toBe('2026-01-02');
    expect(purchaseDay(row, TOKYO)).toBe('2026-01-03');
  });
});

describe('in words', () => {
  it('formats the day itself, in the asked locale', () => {
    const row = { purchased_at: dayToSave('2026-01-02'), created_at: EVENING_SQL };
    expect(formatPurchaseDay(row, { locale: 'en-US', timeZone: CHICAGO, month: 'short', day: 'numeric', year: 'numeric' })).toBe('Jan 2, 2026');
    expect(formatPurchaseDay(row, { locale: 'en-US', timeZone: TOKYO })).toBe('1/2/2026');
  });

  it('"since": the month the server counts the first purchase in', () => {
    expect(formatSavingsSince('2026-04-01T00:00:00Z', 'long')).toBe('April 2026');
    expect(formatSavingsSince('2026-04-01T12:00:00.000Z', 'short')).toBe('Apr 2026');
  });
});
