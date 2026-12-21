/**
 * The words an owner's alert carries when its read was held
 * (scheduler/page-wide-hold.ts): the price was read from the whole page and
 * is far from the seller's newest listed price, which is what a page that no
 * longer shows the product looks like. The alert still goes out, marked, and
 * without a STRONG BUY / GOOD DEAL badge, since that score is worked out from
 * the price in doubt. Approved as worded, 2026-12-21.
 */
const WHY = "this price was read from the whole page and is far from the store's usual listed price, so the page may no longer show this product.";

/** The full line: Discord's field, ntfy's first paragraph. */
export const HELD_READ_LINE = `Check the page before you buy: ${WHY}`;

/** Label for the email's first row and its subject ("Check first: <name> is <price>"). */
export const HELD_READ_LABEL = 'Check first';

/** The email row's text, after the label. */
export const HELD_READ_EMAIL_ROW = WHY;

/** Discord's title prefix. */
export const HELD_READ_DISCORD_PREFIX = 'Check the page — ';

/** ntfy's title prefix. */
export const HELD_READ_NTFY_PREFIX = '[CHECK] ';

/** Web push: added to the body, right after its first part. */
export const HELD_READ_PUSH_SUFFIX = ' — check the page, it may no longer show this product';

/** A combined email's per-item tag, in place of a deal label. */
export const HELD_READ_TAG = 'check the page';
