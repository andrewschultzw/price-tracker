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

/**
 * The sign-in page itself: never a place to come back to after signing in.
 * Compared as the router sees it: dot segments resolved ("/x/../login"),
 * percent-escapes decoded ("/%6Cogin") and in any case ("/LOGIN"; routes
 * match case-insensitively).
 */
function isLoginPage(path: string): boolean {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(path, 'http://app.invalid').pathname);
  } catch {
    // A malformed escape ("/p/50%-off"): the router keeps such a segment as
    // written and still routes it, so it is a page, and not the login page.
    return false;
  }
  // As the router matches /login: any number of trailing slashes.
  return /^\/login\/*$/i.test(pathname);
}

/**
 * The login page, carrying where to come back to (`/login?next=<path>`):
 * `here` is the page the user was on, path and query. Only a path
 * safeReturnPath accepts is carried, and none for the home page or the
 * login page itself.
 */
export function loginUrlReturningTo(here: string): string {
  const path = safeReturnPath(here, '');
  if (!path || path === '/' || isLoginPage(path)) return '/login';
  return `/login?next=${encodeURIComponent(path)}`;
}

/**
 * Where to go after signing in: the `from` our own links put in router
 * state, else the login URL's `?next=` (anyone can craft that link), each
 * only if safeReturnPath accepts it and it isn't the login page; else home.
 */
export function returnPathAfterLogin(stateFrom: unknown, search: string): string {
  const next = new URLSearchParams(search).get('next');
  for (const candidate of [stateFrom, next]) {
    const path = safeReturnPath(candidate, '');
    if (path && !isLoginPage(path)) return path;
  }
  return '/';
}
