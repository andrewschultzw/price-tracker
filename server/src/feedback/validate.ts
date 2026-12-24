import { z } from 'zod';
import { FEEDBACK_LIMITS as L } from './limits.js';

/** A problem with what the user sent. The message is safe to show them. */
export class FeedbackInputError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'FeedbackInputError';
  }
}

/**
 * The same rule as the client's safeHttpUrl (client/src/components/SafeLink.tsx):
 * http(s) only, no user@host, no backslash. Returns the normalized href or null.
 */
export function safeHttpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed) || trimmed.includes('\\')) return null;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password) return null;
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Longest base64 string that can decode to screenshotMaxBytes. */
const BASE64_MAX = Math.ceil(L.screenshotMaxBytes / 3) * 4;

const schema = z.object({
  message: z.string(),
  links: z.array(z.string()).default([]),
  page_path: z.string().nullable().optional(),
  screenshots: z.array(z.string()).default([]),
}).strict();

export interface FeedbackSubmission {
  message: string;
  links: string[];
  page_path: string | null;
  screenshots: Buffer[];
}

/** Refuse a list that is too long. Anything that isn't a list is left to the schema. */
function checkListLength(list: unknown, max: number, name: string): void {
  if (Array.isArray(list) && list.length > max) throw new FeedbackInputError(`At most ${max} ${name}, please.`);
}

/** Check a submission body. Throws FeedbackInputError with a user-facing message. */
export function parseSubmission(body: unknown): FeedbackSubmission {
  // Lengths first: the schema looks at every entry.
  const raw = body as { links?: unknown; screenshots?: unknown } | null | undefined;
  checkListLength(raw?.links, L.linksMax, 'links');
  checkListLength(raw?.screenshots, L.screenshotsMax, 'screenshots');

  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new FeedbackInputError('That feedback could not be read. Please try again.');
  const { links, page_path, screenshots } = parsed.data;

  // Verbatim, except control characters (newlines and tabs stay) and the
  // bidi controls (embeddings, overrides, isolates, and the LRM/RLM/ALM
  // marks), which could reorder how the text reads to Andy.
  const message = parsed.data.message
    .replace(/(?![\n\t])\p{Cc}/gu, '')
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  if (!message) throw new FeedbackInputError('Please write a message.');
  // A character is at most two UTF-16 units, so the first test needs no counting.
  if (message.length > 2 * L.messageMax || Array.from(message).length > L.messageMax) {
    throw new FeedbackInputError(`Messages can be at most ${L.messageMax} characters.`);
  }

  const cleanLinks = links.map(l => l.trim()).filter(Boolean);
  const safeLinks: string[] = [];
  for (const link of cleanLinks) {
    const safe = link.length <= L.linkMaxLength ? safeHttpUrl(link) : null;
    if (!safe) throw new FeedbackInputError('Links must be ordinary web addresses starting with http:// or https://.');
    safeLinks.push(safe);
  }

  let path: string | null = null;
  if (page_path) {
    // Pathname only: no query or fragment (they can carry tokens).
    const p = page_path.split(/[?#]/, 1)[0];
    if (!p.startsWith('/') || p.startsWith('//') || p.length > L.pagePathMax || /[\p{Cc}\s]/u.test(p)) {
      throw new FeedbackInputError('That feedback could not be read. Please try again.');
    }
    path = p;
  }

  const images = screenshots.map(s => {
    if (s.length > BASE64_MAX || !BASE64.test(s)) {
      throw new FeedbackInputError(`Screenshots must be images of at most ${L.screenshotMaxBytes / 1024 / 1024} MB.`);
    }
    const buf = Buffer.from(s, 'base64');
    if (buf.length === 0 || buf.length > L.screenshotMaxBytes) {
      throw new FeedbackInputError(`Screenshots must be images of at most ${L.screenshotMaxBytes / 1024 / 1024} MB.`);
    }
    return buf;
  });

  return { message, links: safeLinks, page_path: path, screenshots: images };
}
