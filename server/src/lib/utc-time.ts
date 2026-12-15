import { z } from 'zod';

/**
 * An invite expiry from an API caller: an ISO date-time with "Z" or an
 * offset, stored the way createInviteCode stores its default (UTC, ISO
 * without the "Z"). One stored shape keeps the JS expiry check and the
 * SQL quota count (`datetime(expires_at)`) in agreement; free-form strings
 * could count as live invites in one and not the other.
 *
 * zod's format check alone is not enough: "+99:99" passes it but is not a
 * date (the transform would throw), and "9999-12-31T23:59:59-14:00" is in
 * the year 10000 in UTC, which SQLite's datetime() reads as NULL.
 */
const LAST_STORABLE = Date.parse('9999-12-31T23:59:59.999Z');

export const inviteExpiryInput = z.string().datetime({ offset: true })
  .refine(value => {
    const at = Date.parse(value);
    return Number.isFinite(at) && at <= LAST_STORABLE;
  }, 'Not a valid date before the year 10000 (UTC)')
  .transform(value => new Date(value).toISOString().replace('Z', ''));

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
