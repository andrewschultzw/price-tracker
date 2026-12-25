/**
 * Placeholder product names, and what to do about them.
 *
 * A client that adds a tracker without knowing the product's name (an agent
 * given only a link, say) has been seen to make one up from the store and the
 * product id: "Amazon Product B0XXXXXXXX". That string then became the public
 * page's display name for good, because the first tracker for a product names
 * its page and the page's name is never updated afterwards.
 *
 * "Several links" names an item the same way when nothing has read its page
 * yet: "New item from <store's host>" (newItemName). Its first read names it.
 *
 * The check is deliberately narrow: only "<Store> Product <10-character id>"
 * and that one.
 * A name a person typed must never be mistaken for one.
 */

// "<Store> Product <id>", the id shaped like an ASIN: B0 + 8 for any store word,
// or an ISBN-10 (the other ASIN form) for Amazon only. Any other 10-character
// code (a part number) is not one.
const PLACEHOLDER_RE = /^(?:([A-Z][A-Za-z]{1,19}) Product B0[A-Z0-9]{8}|(Amazon) Product [0-9]{9}[0-9X])$/;

const NEW_ITEM_RE = /^New item from [a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/** The name of an item until its page is first read. */
export const newItemName = (host: string): string => `New item from ${host}`;

const MAX_NAME_LENGTH = 200; // trackers.name route-layer max

export function isPlaceholderName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  return PLACEHOLDER_RE.test(name.trim()) || NEW_ITEM_RE.test(name.trim());
}


// Titles a retailer shows on a block, error or empty page: never a product name.
const GENERIC_TITLES = new Set([
  'amazon.com', 'amazon', 'robot check', 'sorry! something went wrong!',
  'page not found', 'access denied', 'just a moment...', 'attention required!',
  'service unavailable', 'error', 'not found', 'home',
]);

/** Controls and line/paragraph separators: they stand in for a space. */
function isSeparatorLike(c: number): boolean {
  return c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
}

/**
 * Format code points that are never part of a product name: soft hyphen,
 * zero-width and bidi marks and isolates, variation selectors, the BOM, and the
 * Unicode tag block (a way to hide instructions in text an assistant reads).
 * Dropped without a trace, so a word they sit in stays whole. The zero-width
 * joiner (0x200d) stays: emoji need it.
 */
function isFormat(c: number): boolean {
  return c === 0xad || c === 0x61c
    || (c >= 0x200b && c <= 0x200c) || (c >= 0x200e && c <= 0x200f)
    || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x206f)
    || (c >= 0xfe00 && c <= 0xfe0f) || c === 0xfeff
    || (c >= 0xe0000 && c <= 0xe007f) || (c >= 0xe0100 && c <= 0xe01ef);
}

/**
 * A scraped page title made fit to become a stored name, or null. Same limits
 * as a name from the API (1-200 characters), plus: control and bidi/zero-width
 * characters removed, whitespace collapsed, and nothing that is a bare URL, a
 * generic error-page title or itself a placeholder.
 */
export function usableScrapedTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  // By code point, so the cap can't cut a surrogate pair in half.
  // Controls and line separators become a space; format characters vanish.
  const t = Array.from(raw, ch => {
    const c = ch.codePointAt(0)!;
    return isSeparatorLike(c) ? ' ' : isFormat(c) ? '' : ch;
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  // Same 200 limit as the API's names (textOf counts UTF-16 units): whole code points only.
  let capped = '';
  for (const ch of t) {
    if (capped.length + ch.length > MAX_NAME_LENGTH) break;
    capped += ch;
  }
  capped = capped.trim();
  if (capped.length < 3) return null;
  if (GENERIC_TITLES.has(capped.toLowerCase())) return null;
  if (/^https?:\/\//i.test(capped)) return null;
  if (isPlaceholderName(capped)) return null;
  return capped;
}
