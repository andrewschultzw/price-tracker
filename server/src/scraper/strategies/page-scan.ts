/**
 * Reading a page's HTML in one pass: each reader here only goes forward.
 *
 * Two facts carry them. A tag ends at the next `>`, so of several openings
 * before one `>` the first finds whatever a later one would. And what a
 * search found stays the next one until the place asked about has passed it.
 */

/** The next match at or after a place. Places only go forward. */
export class Ahead {
  private next: RegExpExecArray | null | undefined;

  /** `pattern`: global, and used for nothing else. */
  constructor(private readonly text: string, private readonly pattern: RegExp) {}

  from(place: number): RegExpExecArray | null {
    if (this.next === undefined || (this.next !== null && this.next.index < place)) {
      this.pattern.lastIndex = place;
      this.next = this.pattern.exec(this.text);
    }
    return this.next;
  }
}

const endOf = (m: RegExpExecArray): number => m.index + m[0].length;

export interface Tag {
  /** Where it opens. */
  index: number;
  /** Just after its `>`. */
  end: number;
  /** From its opening to its `>`. */
  text: string;
}

/** The tags that begin with `opening` (as `<div`), each up to its `>`. */
export function* tagsOf(html: string, opening: RegExp): Generator<Tag> {
  const open = new Ahead(html, opening);
  for (let m = open.from(0); m; ) {
    const close = html.indexOf('>', endOf(m));
    if (close === -1) return;
    yield { index: m.index, end: close + 1, text: html.slice(m.index, close + 1) };
    m = open.from(close + 1);
  }
}

/** The first of those tags that holds `attribute`. */
export function firstTag(html: string, opening: RegExp, attribute: RegExp): Tag | null {
  for (const tag of tagsOf(html, opening)) if (attribute.test(tag.text)) return tag;
  return null;
}

/** The text up to the next `<`, maybe empty, if `closing` follows it. */
function textAfter(html: string, place: number, closing: string): string | null {
  const end = html.indexOf('<', place);
  if (end === -1 || html.slice(end, end + closing.length).toLowerCase() !== closing) return null;
  return html.slice(place, end);
}

/** The text of the first `<span>` that holds `attribute` and nothing but text. */
export function spanText(html: string, attribute: RegExp): string | null {
  for (const tag of tagsOf(html, /<span/gi)) {
    if (!attribute.test(tag.text)) continue;
    const text = textAfter(html, tag.end, '</span>');
    if (text) return text;
  }
  return null;
}

/** The text after the first tag that has `attribute`, up to the next tag. */
export function textAfterTagWith(html: string, attribute: RegExp): string | null {
  for (const tag of tagsOf(html, attribute)) {
    const next = html.indexOf('<', tag.end);
    if (next === -1) return null;
    if (next > tag.end) return html.slice(tag.end, next);
  }
  return null;
}

/** What the first of those tags holds that has `closing` after it, at most `max` characters on. */
export function insideTag(html: string, opening: RegExp, attribute: RegExp | null, closing: RegExp, max = Infinity): string | null {
  const closes = new Ahead(html, closing);
  for (const tag of tagsOf(html, opening)) {
    if (attribute && !attribute.test(tag.text)) continue;
    const close = closes.from(tag.end);
    if (!close) return null;
    if (close.index - tag.end <= max) return html.slice(tag.end, close.index);
  }
  return null;
}

/** The page's title: the first `<title>` with nothing but text in it; '' without one. */
export function plainTitle(html: string): string {
  for (const tag of tagsOf(html, /<title/gi)) {
    const text = textAfter(html, tag.end, '</title>');
    if (text !== null) return text;
  }
  return '';
}

/** What the page's JSON-LD scripts hold, one text for each. */
export function* jsonLdTexts(html: string): Generator<string> {
  const open = new Ahead(html, /<script/gi);
  const close = new Ahead(html, /<\/script>/gi);
  for (let m = open.from(0); m; ) {
    const tagEnd = html.indexOf('>', endOf(m)) + 1;
    if (tagEnd === 0) return;
    if (!/type=["']application\/ld\+json["']/i.test(html.slice(endOf(m), tagEnd))) {
      m = open.from(tagEnd);
      continue;
    }
    const end = close.from(tagEnd);
    if (!end) return;
    yield html.slice(tagEnd, end.index);
    m = open.from(endOf(end));
  }
}

/** `content="..."` with something in it. The value may hold a `>`. */
const CONTENT = String.raw`content=["'](?=([^"']+)["'])`;

/**
 * Of the first tag that has it: the last value written after `key` (or after
 * `opening` itself, without a key), with at least `gap` characters before each.
 * `value`: a pattern whose first group, looked ahead at, is the value.
 */
export function valueAfter(
  html: string,
  opening: RegExp,
  key: RegExp | null,
  gap = 0,
  value: RegExp = new RegExp(CONTENT, 'gi'),
): string | null {
  const open = new Ahead(html, opening);
  const keys = key && new Ahead(html, key);
  const values = new Ahead(html, value);
  for (let m = open.from(0); m; ) {
    const close = html.indexOf('>', endOf(m));
    const tagEnd = close === -1 ? html.length : close;
    const k = keys ? keys.from(endOf(m) + gap) : m;
    if (!k) return null;
    if (k.index < tagEnd) {
      let found: RegExpExecArray | null = null;
      for (let v = values.from(endOf(k) + gap); v && v.index < tagEnd; v = values.from(v.index + 1)) found = v;
      if (found) return found[1];
    }
    if (close === -1) return null;
    m = open.from(close + 1);
  }
  return null;
}

/** The content written before `key` in the same tag: the first on the page, or the last of the first tag of `opening` that has it. */
export function contentBefore(html: string, opening: RegExp | null, key: RegExp, gap = 0): string | null {
  const keys = new Ahead(html, key);
  const closes = new Ahead(html, />/g);
  const quotes = new Ahead(html, /["']/g);
  const contents = new Ahead(html, new RegExp(CONTENT, 'gi'));
  /** Whether the key follows this value's end quote, before the next `>`. */
  const hasKey = (c: RegExpExecArray): boolean => {
    const after = quotes.from(endOf(c))!.index + 1;
    const k = keys.from(after + gap);
    return !!k && k.index < (closes.from(after)?.index ?? html.length);
  };
  if (!opening) {
    for (let c = contents.from(0); c; c = contents.from(c.index + 1)) if (hasKey(c)) return c[1];
    return null;
  }
  const open = new Ahead(html, opening);
  for (let m = open.from(0); m; ) {
    const close = html.indexOf('>', endOf(m));
    const tagEnd = close === -1 ? html.length : close;
    let found: RegExpExecArray | null = null;
    for (let c = contents.from(endOf(m) + gap); c && c.index < tagEnd; c = contents.from(c.index + 1)) if (hasKey(c)) found = c;
    if (found) return found[1];
    if (close === -1) return null;
    m = open.from(close + 1);
  }
  return null;
}

/** The page with a space for each part from an opening to its own closing. `closingOf`: a global pattern for the closing of one opening. */
export function withoutParts(html: string, opening: RegExp, closingOf: (opening: RegExpExecArray) => RegExp): string {
  const open = new Ahead(html, opening);
  const closings = new Map<string, Ahead>();
  const parts: string[] = [];
  let from = 0;
  for (let m = open.from(0); m; ) {
    const kind = m[0].toLowerCase();
    let closing = closings.get(kind);
    if (!closing) closings.set(kind, closing = new Ahead(html, closingOf(m)));
    const close = closing.from(endOf(m));
    if (close) {
      parts.push(html.slice(from, m.index), ' ');
      from = endOf(close);
    }
    m = open.from(close ? from : m.index + 1);
  }
  parts.push(html.slice(from));
  return parts.join('');
}

/** The page without its tags, a space for each. */
export function withoutTags(html: string): string {
  const parts: string[] = [];
  let from = 0;
  for (let open = html.indexOf('<'); open !== -1; ) {
    const close = html.indexOf('>', open + 1);
    if (close === -1) break;
    if (close === open + 1) { // "<>" isn't a tag
      open = html.indexOf('<', close);
      continue;
    }
    parts.push(html.slice(from, open), ' ');
    from = close + 1;
    open = html.indexOf('<', from);
  }
  parts.push(html.slice(from));
  return parts.join('');
}

/**
 * A balanced `<div>...</div>` from the given opening tag to its own `</div>`,
 * not the first one after it. Null on malformed markup (missing close).
 */
export function balancedDiv(html: string, opener: Pick<Tag, 'index' | 'end'>): string | null {
  const opens = new Ahead(html, /<div/g);
  const closes = new Ahead(html, /<\/div>/g);
  let depth = 1;
  let i = opener.end;
  while (i < html.length) {
    const nextClose = closes.from(i);
    if (!nextClose) return null;
    const nextOpen = opens.from(i);
    if (nextOpen && nextOpen.index < nextClose.index) {
      depth++;
      i = endOf(nextOpen);
    } else {
      depth--;
      i = endOf(nextClose);
      if (depth === 0) return html.slice(opener.index, i);
    }
  }
  return null;
}

/**
 * The first `<div>` whose class list holds the word "product-price", whole:
 * Newegg's buy box. The rest of its page has many other prices, in rows of
 * recommended and sponsored products.
 */
export function productPriceDiv(html: string): string | null {
  const open = new Ahead(html, /<div/gi);
  const classes = new Ahead(html, /class=["']/gi);
  const quotes = new Ahead(html, /["']/g);
  const closes = new Ahead(html, />/g);
  for (let m = open.from(0); m; ) {
    const tagEnd = html.indexOf('>', endOf(m));
    if (tagEnd === -1) return null;
    let end = -1;
    for (let c = classes.from(endOf(m)); c && c.index < tagEnd; c = classes.from(c.index + 1)) {
      const quote = quotes.from(endOf(c));
      if (!quote || !/\bproduct-price\b/i.test(html.slice(endOf(c), quote.index))) continue;
      const close = closes.from(quote.index + 1); // a class may hold a `>` of its own
      if (close) end = endOf(close);
    }
    if (end !== -1) return balancedDiv(html, { index: m.index, end });
    m = open.from(tagEnd + 1);
  }
  return null;
}

/** The first 50 characters of text after the first tag with this class (a whole word of its list) or this id. */
export function textOfFirst(html: string, by: 'class' | 'id', name: string): string | null {
  const attributes = new Ahead(html, by === 'class' ? /class=["']/gi : /id=["']/gi);
  const quotes = new Ahead(html, /["']/g);
  const closes = new Ahead(html, />/g);
  for (let a = attributes.from(0); a; a = attributes.from(a.index + 1)) {
    const quote = quotes.from(endOf(a));
    if (!quote) return null;
    const value = html.slice(endOf(a), quote.index).toLowerCase();
    if (by === 'class' ? !value.split(/\s/).includes(name) : value !== name) continue;
    const close = closes.from(quote.index + 1);
    if (!close) return null;
    const text = html.slice(endOf(close), endOf(close) + 50).split('<', 1)[0];
    if (text) return text;
  }
  return null;
}
