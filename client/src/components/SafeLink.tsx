import type { MouseEvent, ReactNode } from 'react';

/**
 * The one way the app shows a URL as a link. Text in URLs comes from users
 * and stores, so only http(s) ever becomes a link: javascript:, data:,
 * mailto:, relative paths and anything unparseable stay plain text.
 * External links open in a new tab with no opener and no referrer.
 */

/** The URL, normalised, when it's an absolute http(s) URL; otherwise null. */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // A backslash is read as '/' by the URL parser, so the link could go
  // somewhere other than the text suggests.
  if (!/^https?:\/\//i.test(trimmed) || trimmed.includes('\\')) return null;
  try {
    const url = new URL(trimmed);
    // user@host reads as one site and opens another (shop.example@evil.example).
    if (url.username || url.password) return null;
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

// Long URLs must not push a phone layout sideways.
const WRAP = 'break-words';

interface SafeLinkProps {
  href: string | null | undefined;
  /** Defaults to the URL itself. */
  children?: ReactNode;
  className?: string;
  title?: string;
  /** Inside a clickable card: keep the click from opening the card too. */
  stopPropagation?: boolean;
}

export function SafeLink({ href, children, className, title, stopPropagation }: SafeLinkProps) {
  const safe = safeHttpUrl(href);
  const label = children ?? href ?? '';
  if (!safe) {
    return <span className={className} title={title}>{label}</span>;
  }
  const onClick = stopPropagation ? (e: MouseEvent) => e.stopPropagation() : undefined;
  return (
    <a
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      className={className ?? `text-primary hover:underline ${WRAP}`}
      title={title}
      onClick={onClick}
    >
      {label}
    </a>
  );
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** Drop sentence punctuation that ended up stuck to a URL in prose. Linear:
 *  bracket balance is counted once, then updated as characters come off. */
function trimUrl(raw: string): string {
  const balance: Record<string, number> = {};
  for (const [close, open] of Object.entries(CLOSERS)) {
    let n = 0;
    for (const ch of raw) {
      if (ch === open) n++;
      else if (ch === close) n--;
    }
    balance[close] = n; // < 0: more closers than openers
  }
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1];
    if ('.,;:!?'.includes(last)) {
      end--;
    } else if (last in CLOSERS && balance[last] < 0) {
      balance[last]++; // a closing bracket with no opener inside the URL
      end--;
    } else {
      break;
    }
  }
  return raw.slice(0, end);
}

interface LinkedTextProps {
  text: string;
  linkClassName?: string;
  stopPropagation?: boolean;
}

/** Text with any http(s) URLs in it made clickable; everything else as is. */
export function LinkedText({ text, linkClassName, stopPropagation }: LinkedTextProps) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const url = trimUrl(m[0]);
    const start = m.index ?? 0;
    if (!safeHttpUrl(url)) continue;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      <SafeLink key={start} href={url} className={linkClassName ?? `underline hover:text-primary ${WRAP}`} stopPropagation={stopPropagation}>
        {url}
      </SafeLink>,
    );
    last = start + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
