/**
 * Times inside server messages, shown in the viewer's own time zone.
 *
 * The server embeds an instant in a stored message as ISO-8601 UTC (e.g.
 * "we'll retry after 2026-01-02T15:42:00Z."), so a message read later never
 * goes stale and each viewer sees their own clock ("after 3:42 PM").
 * `locale` / `timeZone` / `now` default to the browser's; tests pass them.
 */

export interface LocalTimeOptions {
  locale?: string
  timeZone?: string
  /** "Today" for deciding whether to add the date; defaults to now. */
  now?: Date
}

// Same pattern as the server's (server/src/lib/instant-text.ts). Not after
// "=", "/", "?" or "&", so an instant inside a URL in a raw error is left alone.
const isoInstantRe = () => /(?<![=/?&])\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z\b/g

function localDayKey(date: Date, opts: LocalTimeOptions): string {
  return date.toLocaleDateString('en-CA', { timeZone: opts.timeZone })
}

/**
 * "3:42 PM" (or the locale's form) for an instant today; with the date
 * ("Jan 3, 3:42 PM") when it falls on another local day.
 */
export function formatLocalTime(date: Date, opts: LocalTimeOptions = {}): string {
  const sameDay = localDayKey(date, opts) === localDayKey(opts.now ?? new Date(), opts)
  return sameDay
    ? date.toLocaleTimeString(opts.locale, { hour: 'numeric', minute: '2-digit', timeZone: opts.timeZone })
    : date.toLocaleString(opts.locale, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: opts.timeZone,
    })
}

/** Replace each embedded ISO instant in `text` with the viewer's local time. */
export function localizeTimes(text: string, opts: LocalTimeOptions = {}): string {
  return text.replace(isoInstantRe(), iso => {
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? iso : formatLocalTime(d, opts)
  })
}

/**
 * A SQLite UTC timestamp ("2026-01-02 15:42:00", as the server stores
 * next_retry_at) as the viewer's local date and time ("Jan 2, 3:42 PM").
 * Unparseable input is returned unchanged.
 */
export function formatSqliteUtcLocal(value: string, opts: LocalTimeOptions = {}): string {
  const d = new Date(value.trim().replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(value.trim()) ? '' : 'Z'))
  if (Number.isNaN(d.getTime())) return value
  return d.toLocaleString(opts.locale, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: opts.timeZone,
  })
}
