/**
 * Instants inside user-facing text.
 *
 * A message that names a time (e.g. "we'll retry after <time>") stores the
 * instant as ISO-8601 UTC ("2026-01-02T15:42:00Z"). The web client shows it
 * in the viewer's own time zone (client/src/lib/local-time.ts).
 */

/** `ms` rounded up to the next whole minute, as "YYYY-MM-DDTHH:MM:00Z". */
export function isoMinuteCeil(ms: number): string {
  return new Date(Math.ceil(ms / 60_000) * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
