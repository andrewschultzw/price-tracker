/**
 * Words for errors a user sees. The API client (api.ts) throws Errors whose
 * message is already a plain sentence, made here from the server's reply;
 * pages and cards show it through errorText().
 */

export const GENERIC_ERROR = 'Something went wrong. Please try again.';
export const UNREACHABLE = "Couldn't reach the server. Check your connection and try again.";
const INVALID = "Some of what you entered isn't valid. Check it and try again.";

/**
 * Thrown by a signed-in call whose session is over, after the page has
 * been sent to sign in: the page is going away, so a caller shows no
 * error of its own for it.
 */
export class SessionExpiredError extends Error {
  constructor() {
    super('Session expired');
    this.name = 'SessionExpiredError';
  }
}

/** What to say about each field the server's validation can refuse. */
const FIELD_TEXT: Record<string, string> = {
  email: 'Enter a valid email address.',
  password: 'The password needs at least 8 characters.',
  new_password: 'The password needs at least 8 characters.',
  display_name: 'Enter a display name of up to 100 characters.',
  name: "The name can't be blank or very long.",
  url: 'Enter a full web address, starting with https://.',
  threshold_price: 'The target price must be more than 0.',
  check_interval_minutes: 'Choose how often to check: every 5 minutes or less often.',
  css_selector: "Where the price is on the page has to be a CSS selector. That one isn't valid.",
  doorbuster_interval_minutes: 'The Doorbuster minutes must be 1 or more.',
  buy_quantity: 'The quantity must be at least 1.',
  quantity: 'The quantity must be at least 1.',
  target_total: 'The target must be more than 0.',
  per_item_ceiling: "The most you'd pay must be more than 0.",
  purchase_price: "The price paid can't be below 0.",
  purchased_at: 'Enter a valid date.',
};

const GONE = "That isn't here any more. It may have been deleted.";
const ITEM_GONE = "That item isn't here any more. It may have been deleted.";
const STORE_GONE = "That store isn't on this item any more. Reload the page and try again.";

/** Codes and bare notes some routes send in place of a sentence. */
const CODE_TEXT: Record<string, string> = {
  invalid_body: INVALID,
  'invalid body': INVALID,
  'Not found': GONE,
  tracker_not_found: ITEM_GONE,
  'tracker not found': ITEM_GONE,
  'Tracker not found': ITEM_GONE,
  'seller not found': STORE_GONE,
  'Tracker URL not found': STORE_GONE,
  'Cannot delete the last remaining seller for a tracker': 'An item needs at least one store.',
  'Could not delete seller': "Couldn't remove that store. Try again.",
  'Token not found': "That key isn't here any more.",
  'Recipient email is required': 'Enter an email address first.',
  already_member: 'That item is already in this project.',
};

/** Written for people: starts with a capital, and names no setting or field like_this. */
const isSentence = (text: string) => /^[A-Z]/.test(text) && !text.includes('_');

/** What a refusal's status alone says. */
function statusText(status: number): string {
  if (status === 400) return INVALID;
  if (status === 404) return GONE;
  if (status === 409) return 'This changed in the meantime. Reload the page and try again.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  if (status >= 500) return 'The server had a problem. Please try again in a moment.';
  return GENERIC_ERROR;
}

/**
 * Sentences for a validation reply, or null if it isn't one. Routes send
 * either of zod's shapes: flatten()'s { formErrors, fieldErrors }, or
 * format()'s { _errors, price: { _errors } }.
 */
function validationText(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const fields = '_errors' in value ? value : (value as { fieldErrors?: unknown }).fieldErrors;
  if (typeof fields !== 'object' || fields === null) return INVALID;
  const known = Object.keys(fields).filter(f => Object.hasOwn(FIELD_TEXT, f)).map(f => FIELD_TEXT[f]);
  return known.length > 0 ? [...new Set(known)].join(' ') : INVALID;
}

/** The sentence for a refused request, from its reply's body and status. */
export function replyText(body: unknown, status: number): string {
  const { error, details } = (typeof body === 'object' && body !== null ? body : {}) as { error?: unknown; details?: unknown };
  if (typeof error === 'string' && error !== '') {
    if (Object.hasOwn(CODE_TEXT, error)) return (CODE_TEXT[error] === INVALID ? validationText(details) : null) ?? CODE_TEXT[error];
    if (isSentence(error)) return error;
    console.error('A reply not written for people', { status, error });
    return statusText(status);
  }
  return validationText(error) ?? statusText(status);
}

/**
 * What to show for a caught error, or null when nothing should be shown
 * (the session is over and the page is on its way to sign in). Only a plain
 * Error's message was written for people; anything else (a TypeError, a
 * reply that wasn't JSON, a browser's own DOMException) is logged and
 * replaced.
 */
export function errorText(err: unknown, fallback = GENERIC_ERROR): string | null {
  if (err instanceof SessionExpiredError) return null;
  if (err instanceof Error && err.name === 'Error' && err.message) return err.message;
  console.error('Unexpected error', err);
  return fallback;
}
