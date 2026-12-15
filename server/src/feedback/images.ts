import { logger } from '../logger.js';
import { FEEDBACK_LIMITS as L } from './limits.js';
import { FeedbackInputError } from './validate.js';

type Sharp = import('sharp').SharpConstructor;

/**
 * sharp is loaded on first use, not at startup: if its native build were
 * missing on a server, only screenshot uploads would fail (logged), not the
 * whole app. probeImageSupport() logs the state once at startup.
 */
let sharpPromise: Promise<Sharp> | null = null;
function loadSharp(): Promise<Sharp> {
  sharpPromise ??= import('sharp').then(m => m.default).catch(err => {
    sharpPromise = null; // allow a later retry
    throw err;
  });
  return sharpPromise;
}

export async function probeImageSupport(): Promise<void> {
  try {
    const sharp = await loadSharp();
    logger.info({ sharp: sharp.versions?.sharp, vips: sharp.versions?.vips }, 'feedback: image support ready');
  } catch (err) {
    logger.error({ err }, 'feedback: image support unavailable (sharp failed to load); screenshot uploads will fail');
  }
}

export interface ProcessedImage {
  data: Buffer;
  width: number;
  height: number;
}

const ACCEPTED = new Set(['png', 'jpeg', 'webp']);

/**
 * Check a screenshot by its content and re-encode it. Accepts PNG, JPEG and
 * WebP as decoded by libvips (the declared type and name are never trusted),
 * caps decoded pixels, applies any EXIF rotation, shrinks to the output
 * size, and writes a fresh WebP. Re-encoding drops all metadata: EXIF, GPS,
 * XMP, ICC. Throws FeedbackInputError for anything that isn't an accepted image.
 */
export async function processScreenshot(input: Buffer): Promise<ProcessedImage> {
  const sharp = await loadSharp();
  const opts = { limitInputPixels: L.maxInputPixels, failOn: 'error' as const, pages: 1 };
  let format: string | undefined;
  try {
    format = (await sharp(input, opts).metadata()).format;
  } catch (err) {
    // libvips refuses an over-limit image from its header, before decoding.
    if (/pixel limit/i.test((err as Error).message)) {
      throw new FeedbackInputError('That screenshot is too large. Try a smaller one.');
    }
    throw new FeedbackInputError('Screenshots must be PNG, JPEG or WebP images.');
  }
  if (!format || !ACCEPTED.has(format)) throw new FeedbackInputError('Screenshots must be PNG, JPEG or WebP images.');
  try {
    const { data, info } = await sharp(input, opts)
      .rotate() // apply EXIF orientation before the metadata goes
      .resize({ width: L.outputMaxEdge, height: L.outputMaxEdge, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch (err) {
    // Valid header but undecodable (truncated, too many pixels, ...).
    logger.warn({ err: (err as Error).message, format, bytes: input.length }, 'feedback: screenshot could not be decoded');
    throw new FeedbackInputError('A screenshot could not be read. Try a different image.');
  }
}
