import { z } from 'zod';
import { callClaudeJson } from '../ai/client.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { getRecentSuccessfulPricesForSeller, reserveAiFallbackCall } from '../db/queries.js';
import { isPlausibilityGuardSuspicious, computePlausibilityBaseline } from './plausibility-guard.js';
import type { FailureKind } from './failure-kind.js';

/**
 * Last-resort price extraction: when every deterministic strategy in
 * extractor.ts has failed, show Haiku the page's visible text and ask for a
 * structured answer. Nothing the model says is trusted on its own:
 *
 *   - the price must appear verbatim in the text we sent (no invented or
 *     computed numbers),
 *   - it must parse, sit in the extractor's sanity range, and pass the
 *     plausibility guard against the seller's recent prices (both
 *     directions: a misread far above the norm would pollute history),
 *   - the model must call the page a product page that is in stock.
 *
 * Off (returns null, so the caller behaves exactly as before) when AI is
 * disabled, the key is missing, the seller is unknown (test-scrape), the
 * per-seller daily cap is spent, or the call fails for any reason.
 */

export const AI_FALLBACK_SOURCE = 'ai_fallback';

/** Characters of visible page text sent to the model. */
export const AI_FALLBACK_TEXT_CAP = 6000;

export const PAGE_KINDS = ['product', 'out_of_stock', 'listing_gone', 'captcha', 'other'] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

export type AiFallbackResult =
  | { accepted: true; price: number; currency: string }
  | { accepted: false; pageKind: PageKind; reason: string };

const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    price: {
      type: ['string', 'null'],
      description:
        'The current purchase price of the main product exactly as written in the page text, ' +
        'copied character for character (for example "$1,299.99"). Null if there is none.',
    },
    currency: { type: ['string', 'null'], description: 'ISO 4217 code, for example "USD".' },
    in_stock: { type: ['boolean', 'null'] },
    page_kind: { type: 'string', enum: [...PAGE_KINDS] },
  },
  required: ['price', 'currency', 'in_stock', 'page_kind'],
  additionalProperties: false,
} as const;

const Answer = z.object({
  price: z.string().nullable(),
  currency: z.string().nullable(),
  in_stock: z.boolean().nullable(),
  page_kind: z.enum(PAGE_KINDS),
});

const SYSTEM_PROMPT =
  'You read the visible text of one retail web page and report the price of the main product ' +
  'the page is about. Ignore prices of other products (recommendations, sponsored items, ' +
  'accessories), coupon or discount amounts, monthly financing amounts, shipping costs and ' +
  'list or "was" prices. Copy the price exactly as it appears in the text. If you are not ' +
  'sure which number is the current price of the main product, return null. page_kind: ' +
  '"product" for a normal product page, "out_of_stock" when it says the item is unavailable, ' +
  '"listing_gone" when the page says the item or page no longer exists, "captcha" for a bot ' +
  'check, "other" for anything else.';

/**
 * Visible text of an HTML page: drops script/style/svg/template blocks and
 * page chrome (header/nav/footer), strips tags, decodes the common entities,
 * collapses whitespace and caps the length.
 */
export function htmlToVisibleText(html: string, cap: number = AI_FALLBACK_TEXT_CAP): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|head|header|nav|footer)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#36;/g, '$')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, cap);
}

/** failure_kind to record when the model looked but no price was accepted. */
export function failureKindForPageKind(pageKind: PageKind): FailureKind {
  if (pageKind === 'listing_gone') return 'listing_gone';
  if (pageKind === 'captcha') return 'captcha';
  return 'no_price';
}

function parseVerbatimPrice(raw: string): number | null {
  const cleaned = raw.replace(/[^0-9.,]/g, '');
  if (!cleaned) return null;
  // "1,299.99" / "1299.99" / "1,299". A lone comma with two trailing digits
  // is a decimal comma ("12,99").
  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) normalized = cleaned.replace(/,/g, '');
  else if (/^\d+,\d{2}$/.test(cleaned)) normalized = cleaned.replace(',', '.');
  else normalized = cleaned.replace(/,/g, '');
  const n = Number(normalized);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Plausibility in both directions against the seller's recent prices: the
 * existing guard rejects a price far below the norm; its mirror rejects one
 * far above it (price > baseline / fraction, i.e. more than double at 0.5).
 */
function isPlausible(price: number, sellerId: number): boolean {
  if (price < 0.01 || price > 999999) return false;
  const recent = getRecentSuccessfulPricesForSeller(sellerId, 10);
  const fraction = config.plausibilityGuardDropThreshold;
  if (isPlausibilityGuardSuspicious(price, recent, fraction)) return false;
  const baseline = computePlausibilityBaseline(recent);
  if (baseline !== null && fraction > 0 && price > baseline / fraction) return false;
  return true;
}

export async function aiFallbackExtract(
  html: string,
  url: string,
  sellerId: number | undefined,
): Promise<AiFallbackResult | null> {
  if (process.env.AI_ENABLED !== 'true' || !process.env.ANTHROPIC_API_KEY) return null;
  if (sellerId === undefined) return null;

  const pageText = htmlToVisibleText(html);
  if (!pageText) return null;

  if (!reserveAiFallbackCall(sellerId, config.aiFallbackDailyCapPerSeller)) {
    logger.info({ trackerUrlId: sellerId, cap: config.aiFallbackDailyCapPerSeller }, 'ai_fallback_cap_reached');
    return null;
  }

  let data: unknown;
  try {
    const resp = await callClaudeJson({
      system: SYSTEM_PROMPT,
      user: `Page URL: ${url}\n\nVisible page text:\n${pageText}`,
      schema: ANSWER_SCHEMA as unknown as Record<string, unknown>,
      maxTokens: 300,
      promptName: 'price_extract',
    });
    data = resp.data;
  } catch (err) {
    logger.warn(
      { trackerUrlId: sellerId, url, err: err instanceof Error ? err.message : String(err) },
      'ai_fallback_call_failed',
    );
    return null;
  }

  const parsed = Answer.safeParse(data);
  if (!parsed.success) {
    logger.warn({ trackerUrlId: sellerId, url }, 'ai_fallback_bad_shape');
    return null;
  }
  const answer = parsed.data;
  const reject = (reason: string): AiFallbackResult => {
    logger.info({ trackerUrlId: sellerId, url, pageKind: answer.page_kind, reason }, 'ai_fallback_rejected');
    return { accepted: false, pageKind: answer.page_kind, reason };
  };

  if (answer.page_kind !== 'product' || answer.in_stock === false) return reject('not an in-stock product page');
  if (!answer.price) return reject('no price');
  const raw = answer.price.trim();
  if (!raw || !pageText.includes(raw)) return reject('price string not found in page text');
  const price = parseVerbatimPrice(raw);
  if (price === null) return reject('price did not parse');
  if (!isPlausible(price, sellerId)) return reject('price failed plausibility');
  const currency = answer.currency && /^[A-Z]{3}$/.test(answer.currency) ? answer.currency : 'USD';

  logger.info({ trackerUrlId: sellerId, url, price }, 'ai_fallback_accepted');
  return { accepted: true, price, currency };
}
