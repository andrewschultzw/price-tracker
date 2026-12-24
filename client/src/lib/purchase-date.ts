/**
 * A purchase's date is a calendar day: the one its buyer picked, whatever
 * time zone it is later read in. The server stores an instant, so:
 *
 * - The purchase form offers today in the user's own time zone, and saves the
 *   picked day at 12:00 UTC, which is that same day almost everywhere.
 * - Purchases saved before that are at 00:00 UTC of the picked day. In the
 *   Americas they used to show a day early; now they show the picked day.
 *   But the form then offered the UTC day, which on an American evening is
 *   already tomorrow. A purchase can't be made after the day it was logged,
 *   so one dated that way shows the day it was logged. Nothing stored changes.
 * - Any other time (the Buy page records the moment) is an instant, shown as
 *   the viewer's local day.
 *
 * `timeZone` defaults to the browser's; tests pass one.
 */

/** YYYY-MM-DD of an instant in a time zone. */
function dayIn(instant: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Today in the user's time zone, as an <input type="date"> takes it. */
export function today(now = new Date(), timeZone?: string): string {
  return dayIn(now, timeZone);
}

/** The instant to save for a picked day (YYYY-MM-DD). */
export function dayToSave(day: string): string {
  return `${day}T12:00:00.000Z`;
}

/** The calendar day (YYYY-MM-DD) a purchase was made. */
export function purchaseDay(purchase: { purchased_at: string; created_at: string }, timeZone?: string): string {
  const at = purchase.purchased_at;
  const picked = at.slice(0, 10);
  if (/T12:00:00(\.0+)?Z$/.test(at)) return picked;
  if (/T00:00:00(\.0+)?Z$/.test(at)) {
    // created_at is SQLite's UTC "YYYY-MM-DD HH:MM:SS".
    const logged = new Date(purchase.created_at.replace(' ', 'T').replace(/Z?$/, 'Z'));
    if (Number.isNaN(logged.getTime()) || dayIn(logged, 'UTC') !== picked) return picked;
    const loggedDay = dayIn(logged, timeZone);
    return loggedDay < picked ? loggedDay : picked;
  }
  const instant = new Date(at);
  return Number.isNaN(instant.getTime()) ? picked : dayIn(instant, timeZone);
}

/** A purchase's day in words, in the reader's locale unless one is given. */
export function formatPurchaseDay(
  purchase: { purchased_at: string; created_at: string },
  { locale, timeZone, ...format }: { locale?: string } & Intl.DateTimeFormatOptions = {},
): string {
  // The day is already worked out: format it as it is, in no other zone.
  return new Date(`${purchaseDay(purchase, timeZone)}T12:00:00Z`).toLocaleDateString(locale, { ...format, timeZone: 'UTC' });
}

/**
 * The month of the savings page's first purchase ("April 2026"). The server
 * counts a purchase in the month its stored date starts with, so this reads
 * it the same way: in a US time zone the first of a month is not the month
 * before.
 */
export function formatSavingsSince(since: string, month: 'long' | 'short'): string {
  return new Date(since).toLocaleDateString('en-US', { month, year: 'numeric', timeZone: 'UTC' });
}
