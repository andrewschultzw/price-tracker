/**
 * Validate a post-login return path so it can't be used as an open redirect.
 *
 * Accepts only a same-origin, app-relative path: a string that starts with a
 * single "/" (so not "//host", which browsers treat as protocol-relative) and
 * contains no backslash (browsers normalise "\" to "/", so "/\host" is "//host")
 * and no control characters (browsers strip tab/CR/LF inside URLs, so "/\t/host"
 * collapses to "//host"). Anything else, including absolute URLs, falls back.
 */
export function safeReturnPath(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//')) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  return raw;
}
