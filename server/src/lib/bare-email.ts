// Basic email shape check. Not RFC 5322 strict — SMTP will reject
// genuinely invalid addresses. We just want to catch obvious typos
// client-side and stop empty-looking strings from hitting SMTP.
// A bare address only: the mail library also reads `any words<a@b.c>`, which
// would put the user's own words in the To line of a mail sent from us. Nor
// one it would change or drop itself: invisible characters (\p{C}, \p{DI}), a
// leading dot, characters that end a host name in a URL, a number for a last
// domain part (an IP address). bare-email.test.ts holds this rule against the
// library's.
const NEVER = String.raw`@\s\p{C}\p{DI}<>()[\]"\\,:;`;
const DOMAIN = String.raw`[^${NEVER}/?#%]+`;
const EMAIL_RE = new RegExp(String.raw`^(?!\.)(?!.*\.(?:\d+|0[xX][\da-fA-F]*)$)[^${NEVER}]+@${DOMAIN}\.${DOMAIN}$`, 'u');
const EMAIL_MAX = 254;

/** The only kind of address mail is sent to (notifications/email.ts), and the only kind saved. */
export const isBareEmail = (value: string): boolean => value.length <= EMAIL_MAX && EMAIL_RE.test(value);
