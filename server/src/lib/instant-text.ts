/**
 * Instants inside user-facing text.
 *
 * A message that names a time (e.g. "we'll retry after <time>") stores the
 * instant as ISO-8601 UTC ("2026-01-02T15:42:00Z"). The web client shows it
 * in the viewer's own time zone (client/src/lib/local-time.ts); plain-text
 * channels with no viewer time zone (emails, webhooks) show it as UTC via
 * utcTimesInText.
 */

// An embedded instant. Same pattern as the client's
// (client/src/lib/local-time.ts). Not after "=", "/", "?" or "&", so an
// instant inside a URL in a raw error is left alone. A fresh regex per use:
// a shared /g regex carries lastIndex between calls.
const isoInstantRe = () => /(?<![=/?&])\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z\b/g;

/** `ms` rounded up to the next whole minute, as "YYYY-MM-DDTHH:MM:00Z". */
export function isoMinuteCeil(ms: number): string {
  return new Date(Math.ceil(ms / 60_000) * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Replace embedded ISO instants with "HH:MM UTC" for plain-text channels. */
export function utcTimesInText(text: string): string {
  return text.replace(isoInstantRe(), iso => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
  });
}
