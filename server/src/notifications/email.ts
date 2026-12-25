import nodemailer, { Transporter } from 'nodemailer';
import { config, isEmailConfigured } from '../config.js';
import { logger } from '../logger.js';
import type { Tracker, TrackerUrlCondition } from '../db/queries.js';
import type { Confidence } from '../ai/confidence.js';
import { conditionLabel, formatPriceWithCondition, memberPrice } from './condition-label.js';
import { isBareEmail } from '../lib/bare-email.js';
import { formatMoney } from '../lib/currency.js';
import { reasonLabel, reasonTitle } from './alert-reason.js';
import { HELD_READ_EMAIL_ROW, HELD_READ_LABEL, HELD_READ_TAG } from './held-read.js';

function emailSubjectPrefix(level: Confidence['level']): string {
  if (level === 'HIGH') return '[Strong Buy] ';
  if (level === 'MEDIUM') return '[Good Deal] ';
  return '';
}

/**
 * Email notification channel. Sends multipart HTML+plaintext alerts over
 * the configured Gmail SMTP transport. The SMTP account is app-wide
 * (configured in .env) and each user supplies only their own recipient
 * address via the `email_recipient` setting.
 *
 * Shape mirrors the other three channels exactly — a price alert and an
 * error alert function, both returning Promise<boolean> where false means
 * "did not send" (either misconfigured or SMTP error, logged inside).
 * A testEmail() function matches the ok/error return shape used by the
 * other channels' test helpers.
 */

let transport: Transporter | null = null;

function getTransport(): Transporter {
  if (transport) return transport;
  if (!isEmailConfigured()) {
    throw new Error('Email channel is not configured (missing SMTP_* env vars)');
  }
  transport = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    // Gmail's 465 is implicit TLS; 587 is STARTTLS. Pick based on port.
    secure: config.smtpPort === 465,
    auth: { user: config.smtpUser, pass: config.smtpPass },
  });
  return transport;
}

/**
 * The one place mail leaves from. Every address is checked here again,
 * whichever way it came in, so the mail library never has to read an odd one.
 * The error doesn't hold the address.
 */
async function deliver(mail: EmailContent & { to: string; messageId?: string }): Promise<void> {
  if (!isBareEmail(mail.to)) throw Object.assign(new Error('Recipient address refused'), { code: 'EADDRESSREFUSED' });
  await getTransport().sendMail({ from: config.smtpFrom, ...mail });
}

/**
 * Test-only helper to drop the cached transport so a re-mocked
 * createTransport takes effect on the next call. Do not call from
 * application code.
 */
export function resetEmailTransportForTesting(): void {
  transport = null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** An amount in its currency (lib/currency.ts); dollars unless given. */
function money(n: number, currency: string = 'USD'): string {
  return formatMoney(n, currency);
}

function priceAlertText(
  tracker: AlertTrackerFields,
  price: number,
  condition: TrackerUrlCondition | null | undefined,
  low: { tier: string; context: string } | null | undefined,
  currency: string,
  held: boolean,
): string {
  const lines = held ? [`${HELD_READ_LABEL}: ${HELD_READ_EMAIL_ROW}`, ''] : [];
  lines.push(
    `${tracker.name} dropped to ${formatPriceWithCondition(price, condition, currency)}`,
    '',
  );
  if (tracker.threshold_price) {
    lines.push(`Target: ${money(tracker.threshold_price, currency)}`);
    // A record low can be above the target.
    if (price <= tracker.threshold_price) lines.push(`Savings: ${money(tracker.threshold_price - price, currency)}`);
  }
  if (low) lines.push(`${reasonLabel(low.tier)}: ${low.context}`);
  lines.push(`Store: ${hostOf(tracker.url)}`);
  const condLabel = conditionLabel(condition);
  if (condLabel) lines.push(`Condition: ${condLabel}`);
  lines.push('', `Buy now: ${tracker.url}`);
  return lines.join('\n');
}

function priceAlertHtml(
  tracker: AlertTrackerFields,
  price: number,
  condition: TrackerUrlCondition | null | undefined,
  low: { tier: string; context: string } | null | undefined,
  currency: string,
  held: boolean,
): string {
  const host = hostOf(tracker.url);
  const condLabel = conditionLabel(condition);
  // Inline tag in the headline price line so the condition is visible at a
  // glance — same shape as the other channels' "$239 (Warehouse)" rendering.
  const priceHeadline = condLabel
    ? `${money(price, currency)} <span style="font-size: 16px; color: #6b7280; font-weight: 500;">(${escapeHtml(condLabel)})</span>`
    : money(price, currency);
  const targetRows = tracker.threshold_price
    ? `<tr><td style="color: #6b7280;">Target</td><td style="font-weight: 600;">${money(tracker.threshold_price, currency)}</td></tr>${price <= tracker.threshold_price ? `
    <tr><td style="color: #6b7280;">Savings</td><td style="font-weight: 600; color: #16a34a;">${money(tracker.threshold_price - price, currency)}</td></tr>` : ''}`
    : '';
  const recordRow = low
    ? `<tr><td style="color: #6b7280;">${reasonLabel(low.tier)}</td><td style="font-weight: 600;">${escapeHtml(low.context)}</td></tr>`
    : '';
  const conditionRow = condLabel
    ? `<tr><td style="color: #6b7280;">Condition</td><td style="font-weight: 600;">${escapeHtml(condLabel)}</td></tr>`
    : '';
  const heldRow = held
    ? `<tr><td style="color: #92400e; font-weight: 600; vertical-align: top;">${HELD_READ_LABEL}</td><td style="color: #92400e;">${escapeHtml(HELD_READ_EMAIL_ROW)}</td></tr>`
    : '';
  return `<!doctype html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 24px;">
  <h2 style="margin: 0 0 8px 0; font-size: 18px;">${escapeHtml(tracker.name)}</h2>
  <div style="font-size: 28px; font-weight: 700; color: #16a34a; margin: 8px 0 16px 0;">${priceHeadline}</div>
  <table style="border-collapse: collapse; margin-bottom: 20px;" cellpadding="4">
    ${heldRow}
    ${targetRows}
    ${recordRow}
    <tr><td style="color: #6b7280;">Store</td><td>${escapeHtml(host)}</td></tr>
    ${conditionRow}
  </table>
  <a href="${escapeAttr(tracker.url)}" style="display: inline-block; background: #2563eb; color: #fff; text-decoration: none; padding: 10px 20px; border-radius: 8px; font-weight: 500;">Buy now</a>
</body></html>`;
}

function errorAlertText(tracker: Tracker, error: string, itemUrl: string): string {
  return [
    `Can't check the price: ${tracker.name}`,
    '',
    error,
    '',
    `In Price Tracker: ${itemUrl}`,
    `The store's page: ${tracker.url}`,
  ].join('\n');
}

function errorAlertHtml(tracker: Tracker, error: string, itemUrl: string): string {
  return `<!doctype html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 24px;">
  <h2 style="margin: 0 0 8px 0; font-size: 18px;">Can't check the price: ${escapeHtml(tracker.name)}</h2>
  <div style="background: #fef2f2; color: #991b1b; padding: 12px 16px; border-radius: 8px; margin: 12px 0;">${escapeHtml(error)}</div>
  <p><a href="${escapeAttr(itemUrl)}" style="color: #2563eb;">Open the item in Price Tracker</a></p>
  <p><a href="${escapeAttr(tracker.url)}" style="color: #6b7280;">Open the store's page</a></p>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
function escapeAttr(s: string): string {
  return escapeHtml(s);
}

/** Subject, plaintext and HTML of one email, ready for sendEmail(). */
export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

/** The fields of a (synthetic, per-seller) tracker a price alert renders. */
export type AlertTrackerFields = Pick<Tracker, 'name' | 'url' | 'threshold_price'>;

type LowInfo = { tier: string; context: string };

/** "Price drop", or what the reason is called when there is no target. */
function alertKind(thresholdPrice: number | null, low?: LowInfo | null): string {
  return low && !thresholdPrice ? reasonTitle(low.tier) : 'Price drop';
}

/**
 * Render one seller's price alert. Returns null when there is nothing to
 * alert on (no target and no record-low/stock reason), the guard
 * sendEmailPriceAlert has always had.
 */
export function buildPriceAlertEmail(
  tracker: AlertTrackerFields,
  currentPrice: number,
  aiCommentary?: string | null,
  confidence?: Confidence | null,
  condition?: TrackerUrlCondition | null,
  low?: LowInfo | null,
  // The price's store's currency (lib/currency.ts); every amount is in it.
  currency: string = 'USD',
  // A held read (notifications/held-read.ts): "Check first", no deal badge.
  held: boolean = false,
): EmailContent | null {
  // Record-low alerts (phase 1) fire without a threshold; all others need one.
  if (!tracker.threshold_price && !low) return null;
  const baseText = priceAlertText(tracker, currentPrice, condition, low, currency, held);
  const baseHtml = priceAlertHtml(tracker, currentPrice, condition, low, currency, held);

  // Plaintext: aiCommentary then "About this deal" line.
  const textParts: string[] = [baseText];
  if (aiCommentary) textParts.push(aiCommentary);
  if (confidence && confidence.reasons.length > 0) {
    textParts.push(`About this deal: ${confidence.reasons.join(' · ')}`);
  }
  const text = textParts.join('\n\n');

  // HTML: inject aiCommentary + reasons block before </body>.
  const htmlInjections: string[] = [];
  if (aiCommentary) {
    htmlInjections.push(`<p style="margin-top: 16px; color: #374151;">${escapeHtml(aiCommentary)}</p>`);
  }
  if (confidence && confidence.reasons.length > 0) {
    const reasonsHtml = confidence.reasons.map(r => escapeHtml(r)).join(' &middot; ');
    htmlInjections.push(
      `<p style="margin-top: 16px; color: #374151;"><strong>About this deal:</strong> ${reasonsHtml}</p>`,
    );
  }
  const html = htmlInjections.length > 0
    ? baseHtml.replace('</body>', `${htmlInjections.join('\n')}\n</body>`)
    : baseHtml;

  const subjectPrefix = confidence ? emailSubjectPrefix(confidence.level) : '';
  // Tag the subject too so the condition is readable in the inbox preview
  // before opening — formatPriceWithCondition() returns plain "$X" for 'new'
  // (no parens) so today's subject lines stay identical when winning URL is new.
  const priceTagged = formatPriceWithCondition(currentPrice, condition, currency);
  const subject = held
    ? `${HELD_READ_LABEL}: ${tracker.name} is ${priceTagged}`
    : `${subjectPrefix}${alertKind(tracker.threshold_price, low)}: ${tracker.name} is ${priceTagged}`;
  return { subject, text, html };
}

/** One seller's alert inside a combined (batched) email. */
export interface CombinedAlertItem {
  trackerId: number;
  /** The product's own name, without the "@ site" suffix. */
  productName: string;
  url: string;
  price: number;
  /** The seller's price before this alert; shown struck through when higher. */
  oldPrice: number | null;
  thresholdPrice: number | null;
  confidence: Confidence | null;
  aiCommentary: string | null;
  condition: TrackerUrlCondition | null;
  low: LowInfo | null;
  /** The store's currency; every amount of this item is in it. Dollars if absent. */
  currency?: string;
  /** A held read (notifications/held-read.ts): tagged "check the page", no deal label. */
  held?: boolean;
}

const CONFIDENCE_RANK: Record<Confidence['level'], number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };
const SUBJECT_NAME_MAX = 40;

function truncateName(name: string): string {
  return name.length > SUBJECT_NAME_MAX ? `${name.slice(0, SUBJECT_NAME_MAX - 1)}…` : name;
}

function dealLabel(confidence: Confidence | null): string {
  if (confidence?.level === 'HIGH') return 'Strong Buy';
  if (confidence?.level === 'MEDIUM') return 'Good Deal';
  return '';
}

/** A held read has no deal score: its confidence came from the price in doubt. */
function dealConfidence(it: CombinedAlertItem): Confidence | null {
  return it.held ? null : it.confidence;
}

/** Products in the order they first appear; each product's sites lowest price first. */
function orderItems(items: CombinedAlertItem[]): CombinedAlertItem[] {
  const firstSeen = new Map<number, number>();
  items.forEach((it, i) => { if (!firstSeen.has(it.trackerId)) firstSeen.set(it.trackerId, i); });
  return [...items].sort((a, b) =>
    firstSeen.get(a.trackerId)! - firstSeen.get(b.trackerId)! || a.price - b.price);
}

/**
 * Render several alerts (one user, one batching window) as one email. The
 * subject carries the strongest deal label in the batch. One product on
 * several sites reads "Price drop: X at 2 sites, from $Y"; several
 * products read "4 price alerts: A $x, B $y, +1 more" (the count is
 * alerts, i.e. product-site pairs; "+N more" counts further products).
 */
export function buildCombinedPriceAlertEmail(items: CombinedAlertItem[]): EmailContent {
  const ordered = orderItems(items);
  let strongest: Confidence | null = null;
  for (const it of ordered) {
    const c = dealConfidence(it);
    if (c && (!strongest || CONFIDENCE_RANK[c.level] > CONFIDENCE_RANK[strongest.level])) {
      strongest = c;
    }
  }
  const prefix = strongest ? emailSubjectPrefix(strongest.level) : '';

  // First item per product is its cheapest site (orderItems sorted it so).
  const perProduct = ordered.filter((it, i) => ordered.findIndex(o => o.trackerId === it.trackerId) === i);

  let subject: string;
  if (perProduct.length === 1) {
    const kinds = new Set(ordered.map(it => alertKind(it.thresholdPrice, it.low)));
    const kind = kinds.size === 1 ? [...kinds][0] : 'Price alerts';
    const cheapest = perProduct[0];
    subject = `${prefix}${kind}: ${cheapest.productName} at ${ordered.length} sites, from ` +
      formatPriceWithCondition(cheapest.price, cheapest.condition, cheapest.currency);
  } else {
    const named = perProduct.slice(0, 2).map(it => `${truncateName(it.productName)} ${money(it.price, it.currency)}`);
    const more = perProduct.length - named.length;
    subject = `${prefix}${ordered.length} price alerts: ${named.join(', ')}${more > 0 ? `, +${more} more` : ''}`;
  }

  const wasPrice = (it: CombinedAlertItem): number | null =>
    it.oldPrice !== null && it.oldPrice > it.price ? it.oldPrice : null;

  const textBlocks = ordered.map(it => {
    const label = it.held ? HELD_READ_TAG : dealLabel(it.confidence);
    const was = wasPrice(it);
    const lines = [
      `${it.productName} @ ${hostOf(it.url)}: ${formatPriceWithCondition(it.price, it.condition, it.currency)}` +
        `${was !== null ? ` (was ${money(was, it.currency)})` : ''}${label ? ` [${label}]` : ''}`,
    ];
    if (it.thresholdPrice) lines.push(`  Target: ${money(it.thresholdPrice, it.currency)}`);
    if (it.low) lines.push(`  ${reasonLabel(it.low.tier)}: ${it.low.context}`);
    if (it.confidence && it.confidence.reasons.length > 0) {
      lines.push(`  About this deal: ${it.confidence.reasons.join(' · ')}`);
    }
    lines.push(`  Buy now: ${it.url}`);
    return lines.join('\n');
  });
  const text = `${ordered.length} price alerts\n\n${textBlocks.join('\n\n')}`;

  const rowsHtml = ordered.map(it => {
    const label = dealLabel(it.confidence);
    const condLabel = conditionLabel(it.condition);
    const was = wasPrice(it);
    const details: string[] = [];
    if (it.thresholdPrice) details.push(`Target ${money(it.thresholdPrice, it.currency)}`);
    if (condLabel) details.push(escapeHtml(condLabel));
    if (it.low) details.push(escapeHtml(it.low.context));
    if (it.confidence && it.confidence.reasons.length > 0) {
      details.push(it.confidence.reasons.map(r => escapeHtml(r)).join(' &middot; '));
    }
    const badge = it.held
      ? ` <span style="background: #fef3c7; color: #92400e; border-radius: 4px; padding: 1px 6px; font-size: 12px;">${HELD_READ_TAG}</span>`
      : label
        ? ` <span style="background: #dcfce7; color: #166534; border-radius: 4px; padding: 1px 6px; font-size: 12px;">${label}</span>`
        : '';
    const wasHtml = was !== null
      ? ` <span style="color: #6b7280; text-decoration: line-through; font-size: 14px; font-weight: 400;">${money(was, it.currency)}</span>`
      : '';
    return `<tr><td style="padding: 12px 0; border-top: 1px solid #e5e7eb;">
      <div style="font-weight: 600;">${escapeHtml(it.productName)} <span style="color: #6b7280; font-weight: 400;">@ ${escapeHtml(hostOf(it.url))}</span>${badge}</div>
      <div style="font-size: 20px; font-weight: 700; color: #16a34a; margin: 4px 0;">${money(it.price, it.currency)}${wasHtml}</div>
      ${details.length > 0 ? `<div style="color: #6b7280; font-size: 13px;">${details.join(' &middot; ')}</div>` : ''}
      <a href="${escapeAttr(it.url)}" style="color: #2563eb;">Buy now</a>
    </td></tr>`;
  }).join('\n');
  const html = `<!doctype html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 24px;">
  <h2 style="margin: 0 0 8px 0; font-size: 18px;">${ordered.length} price alerts</h2>
  <table style="border-collapse: collapse; width: 100%;">
    ${rowsHtml}
  </table>
</body></html>`;

  return { subject, text, html };
}

/**
 * What to log (or store) of a failed send. A mail error's message, and other
 * fields of it, can carry the recipient's address, so only its codes
 * (originalCode: the system's own, as ECONNREFUSED under ESOCKET). One
 * without a code isn't from the mail server: it names no recipient, and its
 * message and stack are the only detail there is.
 */
export function mailErrorForLog(err: unknown): Record<string, unknown> {
  const e = (err ?? {}) as { name?: string; message?: string; stack?: string; code?: string; originalCode?: string; responseCode?: number; command?: string };
  if (e.code === undefined) return { name: e.name, message: e.message ?? String(err), stack: e.stack };
  return { name: e.name, code: e.code, originalCode: e.originalCode, responseCode: e.responseCode, command: e.command };
}

/**
 * Send one rendered email. Throws on failure: callers that retry (the
 * outbox) decide what a failure means. A stable messageId lets a re-sent
 * batch carry the same Message-ID header as its first attempt.
 */
export async function sendEmail(recipient: string, content: EmailContent, messageId?: string): Promise<void> {
  await deliver({
    to: recipient,
    subject: content.subject,
    text: content.text,
    html: content.html,
    ...(messageId ? { messageId } : {}),
  });
}

export async function sendEmailPriceAlert(
  tracker: Tracker,
  currentPrice: number,
  recipient: string,
  aiCommentary?: string | null,
  confidence?: Confidence | null,
  condition?: TrackerUrlCondition | null,
  low?: LowInfo | null,
  currency: string = 'USD',
): Promise<boolean> {
  const content = buildPriceAlertEmail(tracker, currentPrice, aiCommentary, confidence, condition, low, currency);
  if (!content) return false;
  try {
    await sendEmail(recipient, content);
    logger.info({ trackerId: tracker.id, price: currentPrice }, 'Email price alert sent');
    return true;
  } catch (err) {
    logger.error({ err: mailErrorForLog(err), trackerId: tracker.id }, 'Email price alert failed');
    return false;
  }
}

export async function sendEmailErrorAlert(
  tracker: Tracker,
  errorMsg: string,
  recipient: string,
  itemUrl: string,
): Promise<boolean> {
  try {
    await deliver({
      to: recipient,
      subject: `Can't check the price: ${tracker.name}`,
      text: errorAlertText(tracker, errorMsg, itemUrl),
      html: errorAlertHtml(tracker, errorMsg, itemUrl),
    });
    logger.info({ trackerId: tracker.id }, 'Email error alert sent');
    return true;
  } catch (err) {
    logger.error({ err: mailErrorForLog(err), trackerId: tracker.id }, 'Email error alert failed');
    return false;
  }
}

import type { Project as ProjectType2, BasketState as BasketStateType2, BasketMember as BasketMemberType2 } from '../projects/types.js';

function basketEmailText(project: ProjectType2, basket: BasketStateType2, members: BasketMemberType2[], aiCommentary?: string | null): string {
  if (basket.total === null) return '';
  const c = basket.currency ?? 'USD';
  const memberLines = members.map(m => `  • ${m.tracker_name} — ${memberPrice(m, c)}`).join('\n');
  const base = `Project ready: ${project.name}\n\n` +
    `Total: ${money(basket.total, c)} (target ${money(project.target_total, c)}, savings ${money(project.target_total - basket.total, c)})\n\n` +
    `Items:\n${memberLines}\n`;
  return aiCommentary ? `${base}\n${aiCommentary}\n` : base;
}

function basketEmailHtml(project: ProjectType2, basket: BasketStateType2, members: BasketMemberType2[], aiCommentary?: string | null): string {
  if (basket.total === null) return '';
  const c = basket.currency ?? 'USD';
  const memberRows = members.map(m =>
    `<li>${escapeHtml(m.tracker_name)} — <strong>${memberPrice(m, c)}</strong></li>`
  ).join('');
  const aiBlock = aiCommentary ? `<p><em>${escapeHtml(aiCommentary)}</em></p>` : '';
  return `<h2>Project ready: ${escapeHtml(project.name)}</h2>` +
    `<p>Total: <strong>${money(basket.total, c)}</strong> ` +
    `(target ${money(project.target_total, c)}, savings ${money(project.target_total - basket.total, c)})</p>` +
    `<ul>${memberRows}</ul>${aiBlock}`;
}

export async function sendEmailBasketAlert(
  project: ProjectType2,
  basket: BasketStateType2,
  members: BasketMemberType2[],
  recipient: string,
  aiCommentary?: string | null,
): Promise<boolean> {
  if (basket.total === null) return false;
  try {
    await deliver({
      to: recipient,
      subject: `Project ready: ${project.name} hit ${money(basket.total, basket.currency ?? 'USD')}`,
      text: basketEmailText(project, basket, members, aiCommentary ?? null),
      html: basketEmailHtml(project, basket, members, aiCommentary ?? null),
    });
    logger.info({ projectId: project.id, total: basket.total }, 'Email basket alert sent');
    return true;
  } catch (err) {
    logger.error({ err: mailErrorForLog(err), projectId: project.id }, 'Email basket alert failed');
    return false;
  }
}

/**
 * Send a purchase-arm notification. `title` and `plainText` come from
 * `purchaseArmContent()` in purchase-arm.ts so the copy stays canonical
 * and consistent across all channels.
 */
export async function sendEmailPurchaseArm(
  trackerName: string,
  currentPrice: number,
  buyUrl: string,
  recipient: string,
  title: string,
  plainText: string,
  trackerId: number,
): Promise<boolean> {
  const html = `<!doctype html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 24px;">
  <h2 style="margin: 0 0 8px 0; font-size: 18px;">${escapeHtml(title)}</h2>
  <div style="font-size: 28px; font-weight: 700; color: #16a34a; margin: 8px 0 16px 0;">${money(currentPrice)}</div>
  <p style="color: #374151;">${escapeHtml(plainText)}</p>
  <a href="${escapeAttr(buyUrl)}" style="display: inline-block; background: #16a34a; color: #fff; text-decoration: none; padding: 10px 20px; border-radius: 8px; font-weight: 500;">Buy it yourself on Amazon</a>
</body></html>`;

  try {
    await deliver({
      to: recipient,
      subject: title,
      text: plainText,
      html,
    });
    // The tracker id, never its name (the user's own label).
    logger.info({ trackerId, price: currentPrice }, 'Email purchase arm sent');
    return true;
  } catch (err) {
    logger.error({ err: mailErrorForLog(err), trackerId }, 'Email purchase arm failed');
    return false;
  }
}

/**
 * Settings page "Send test email" endpoint backing. Returns the same
 * {ok, error} shape the other channels' test helpers use so the UI
 * branch is uniform.
 */
/** Digest delivery (phase 3). */
export async function sendEmailDigest(
  recipient: string,
  subject: string,
  text: string,
  html: string,
): Promise<boolean> {
  try {
    await deliver({ to: recipient, subject, text, html });
    logger.info('Email digest sent');
    return true;
  } catch (err) {
    logger.error({ err: mailErrorForLog(err) }, 'Email digest failed');
    return false;
  }
}

export async function testEmail(recipient: string): Promise<{ ok: boolean; error?: string }> {
  if (!isEmailConfigured()) {
    return { ok: false, error: 'Email channel is not configured on the server' };
  }
  try {
    await deliver({
      to: recipient,
      subject: 'Price Tracker — Test email',
      text: 'This is a test email from Price Tracker. If you got this, your notifications are wired up correctly.',
      html: '<p>This is a test email from Price Tracker. If you got this, your notifications are wired up correctly.</p>',
    });
    return { ok: true };
  } catch (err) {
    // Provider replies can name the server's mail setup (auth, host), so
    // they stay out of the response.
    const e = (err ?? {}) as { code?: string; responseCode?: number; command?: string };
    logger.error(mailErrorForLog(err), 'Test email failed');
    // A permanent "no such mailbox / bad address" reply (550-553) to the
    // recipient. Relay-denied and greylisting replies are the server's side.
    const recipientRefused = (e.command === 'RCPT TO' || e.code === 'EENVELOPE')
      && e.responseCode !== undefined && e.responseCode >= 550 && e.responseCode <= 553;
    return {
      ok: false,
      error: recipientRefused
        ? 'The test email could not be sent to that address. Check it and try again.'
        : 'The test email could not be sent. Please try again later.',
    };
  }
}
