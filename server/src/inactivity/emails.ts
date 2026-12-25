import type { EmailContent } from '../notifications/email.js';
import { formatMoney } from '../lib/currency.js';
import { formatPriceWithCondition } from '../notifications/condition-label.js';
import { storeCurrency } from '../db/queries.js';
import { config } from '../config.js';
import type { ReminderTracker } from '../db/inactivity.js';

/**
 * The two inactivity emails, in Andy's approved wording (2026-12-21, "items" since 2026-12-24). Names
 * (the user's and their trackers') are the user's own text: escaped in the
 * HTML, and never in a subject.
 */

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const BODY_STYLE = "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 24px;";
const BUTTON_STYLE = 'display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; padding: 10px 18px; border-radius: 6px;';

function html(paragraphs: string[]): string {
  return `<!doctype html>
<html><body style="${BODY_STYLE}">
${paragraphs.map(p => `  ${p}`).join('\n')}
</body></html>`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** One tracker's line: its price in its store's currency, and how that compares with its target. */
export function trackerLine(t: ReminderTracker): string {
  if (t.price_gap) return `${t.name}: no new price at the moment`;
  if (t.last_price === null) return `${t.name}: no price yet`;
  const cur = storeCurrency(t.normalized_url, t.url);
  const price = formatPriceWithCondition(t.last_price, t.price_condition, cur);
  if (t.threshold_price === null) return `${t.name}: ${price}`;
  const target = formatMoney(t.threshold_price, cur);
  return t.last_price <= t.threshold_price
    ? `${t.name}: ${price}, below your target of ${target}`
    : `${t.name}: ${price}, above your target of ${target}`;
}

/** The 60-day reminder. `token` is the pause link's, shown only here. */
export function reminderEmail(name: string, count: number, top: ReminderTracker[], token: string): EmailContent {
  const base = config.publicUrl;
  const trackersUrl = `${base}/`;
  const pauseUrl = `${base}/pause-account#t=${token}`;
  const opening = "It's been a couple of months since you last checked in on Price Tracker.";
  const watching = count === 0
    ? "You don't have any items right now."
    : `Your ${plural(count, 'item is', 'items are')} still watching prices, and here's what's happening with ${count === 1 ? 'it' : 'them'} right now:`;
  const lines = count === 0 ? [] : top.map(trackerLine);
  const pauseLine = "we'll pause it and stop checking prices. Your items stay saved, and signing in any time turns everything back on.";
  const closing = "If we don't hear from you in the next 30 days, we'll pause it for you.";

  const text = [
    `Hi ${name},`,
    '',
    `${opening} ${watching}`,
    ...(lines.length ? ['', ...lines.map(l => `- ${l}`)] : []),
    '',
    `See my items: ${trackersUrl}`,
    '',
    "Not using it anymore? That's fine.",
    `I don't need my account: ${pauseUrl}`,
    `(${pauseLine})`,
    '',
    closing,
  ].join('\n');

  const body = html([
    `<p>Hi ${esc(name)},</p>`,
    `<p>${esc(opening)} ${esc(watching)}</p>`,
    ...(lines.length ? [`<ul>${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>`] : []),
    `<p><a href="${esc(trackersUrl)}" style="${BUTTON_STYLE}">See my items</a></p>`,
    `<p>Not using it anymore? That's fine.</p>`,
    `<p><a href="${esc(pauseUrl)}" style="color: #2563eb;">I don't need my account</a>: ${esc(pauseLine)}</p>`,
    `<p>${esc(closing)}</p>`,
  ]);
  return { subject: 'Still watching prices for you', text, html: body };
}

/** The 90-day "paused" email. */
export function pausedEmail(name: string, count: number): EmailContent {
  const signInUrl = `${config.publicUrl}/login`;
  const what = count === 0
    ? "Since we haven't seen you in a while, we've paused your Price Tracker account. Nothing was deleted."
    : `Since we haven't seen you in a while, we've paused your Price Tracker account and stopped checking prices on your ${plural(count, 'item', 'items')}. Nothing was deleted.`;
  const back = 'Want it back? Just sign in and everything starts again right where it left off.';
  const text = [`Hi ${name},`, '', what, '', back, '', `Sign in: ${signInUrl}`].join('\n');
  const body = html([
    `<p>Hi ${esc(name)},</p>`,
    `<p>${esc(what)}</p>`,
    `<p>${esc(back)}</p>`,
    `<p><a href="${esc(signInUrl)}" style="${BUTTON_STYLE}">Sign in</a></p>`,
  ]);
  return { subject: 'Your Price Tracker account is paused', text, html: body };
}
