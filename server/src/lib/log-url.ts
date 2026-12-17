/**
 * URLs as the logs may show them: scheme, host (with port) and path. Never
 * the userinfo, query or fragment, which can hold credentials, session or
 * affiliate ids, or tokens. The logger applies these itself (logger.ts), so
 * log sites can pass a store URL as is.
 */

export const UNPARSEABLE_URL = '[unparseable url]';
export const NOT_HTTP_URL = '[non-http url]';

// A scheme as the URL parser reads one: `https:/x` and `https:\\x` are
// https URLs. Any other `word://` counts too. (A bare `https:x` is a URL to
// the parser as well, but `http:8080` in plain text is not; the scraper
// writes URLs out through canonicalHref, which adds the slashes.)
const SCHEME = /^(https?:[/\\]+|[a-z][a-z0-9+.-]*:\/\/)/i;

/**
 * A URL as the URL parser writes it back (or the input, if it won't parse).
 * That percent-encodes spaces, quotes and angle brackets, and turns
 * `https:\\host` into `https://host/`. Error messages that quote a store URL
 * use this form, so redactUrls always sees the URL whole: stored URLs are
 * not canonical, and one with a space in its query would otherwise be cut
 * at the space, leaving the rest of the query in the log.
 */
export function canonicalHref(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

/**
 * One URL for a log line. A string with no scheme (a normalized tracker key
 * such as `amazon.com/dp/x?color=red`) comes back as host and path, still
 * with no scheme. Anything that isn't a string is returned unchanged.
 */
export function logUrl(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const hasScheme = SCHEME.test(value);
  let url: URL;
  try {
    url = new URL(hasScheme ? value : `https://${value}`);
  } catch {
    return UNPARSEABLE_URL;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return NOT_HTTP_URL;
  const hostAndPath = `${url.host}${url.pathname}`;
  return hasScheme ? `${url.protocol}//${hostAndPath}` : hostAndPath;
}

// An http(s) URL inside free text (an error message, a stack, Playwright's
// call log). No word boundary before it (`at_https://...` is still a URL),
// and any run of slashes or backslashes after the scheme, as the parser
// allows. It ends only at whitespace, `"`, `<` or `>`: the characters the
// parser's own form (canonicalHref) always percent-encodes, anywhere in a
// URL. (`'` and a backtick are left raw in some parts, so they can't end it.)
const URL_IN_TEXT = /https?:[/\\]+[^\s"<>]+/gi;
// Punctuation that ends a sentence or closes a quote, rather than the URL:
// kept in the text.
const TRAILING = /[).,;:!'`]+$/;

/**
 * Every http(s) URL inside a piece of text, reduced as logUrl does. A URL
 * holding a raw space, `"`, `<` or `>` would be cut there; messages quote
 * store URLs through canonicalHref so that can't happen.
 */
export function redactUrls(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => {
    const tail = TRAILING.exec(match)?.[0] ?? '';
    return (logUrl(match.slice(0, match.length - tail.length)) as string) + tail;
  });
}
