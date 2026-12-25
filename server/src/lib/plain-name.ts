/**
 * A name as one line of plain text: no line breaks or other control
 * characters, nor hidden ones that turn the text after them around or carry
 * text of their own (tags; a few flags drawn with those become a plain one).
 * '' when nothing in it can be seen. Joiners inside a name stay: some scripts
 * and emoji need them.
 */
export function plainName(s: string): string {
  const name = s.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Bidi_Control}\u{E0000}-\u{E007F}]/gu, '').trim();
  // U+2800 is the blank braille pattern: a symbol with nothing to see.
  const visible = name.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '');
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(visible) ? name : '';
}
