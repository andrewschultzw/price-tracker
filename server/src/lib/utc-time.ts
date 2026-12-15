/**
 * Whether a stored expiry time has passed. Expiry columns hold UTC in a few
 * shapes: `toISOString()` ("2026-01-02T03:04:05.000Z"), SQLite's
 * "2026-01-02 03:04:05", the same without the "Z", a bare date (midnight
 * UTC), or a value with an explicit offset. Appending "Z" to all of them, as
 * the callers used to, made the "...Z" ones an Invalid Date that never
 * expired. A value that cannot be read counts as expired (fail closed).
 */
export function utcTimePassed(value: string, now: number = Date.now()): boolean {
  let iso = value.trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += 'T00:00:00';
  if (!/(z|[+-]\d\d:?\d\d)$/i.test(iso)) iso += 'Z';
  const at = Date.parse(iso);
  return !(at > now);
}
