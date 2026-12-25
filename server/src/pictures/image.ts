import { loadSharp } from '../lib/sharp.js';
import { PictureRefused } from './fetch.js';
import { PICTURE_LIMITS as L } from './limits.js';

export interface Picture {
  data: Buffer;
  width: number;
  height: number;
}

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** What the first bytes say it is; null for anything we don't take. */
function formatOf(b: Buffer): 'png' | 'jpeg' | 'webp' | null {
  if (b.length < 12) return null;
  if (b.subarray(0, 8).equals(PNG_START)) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

const SCAN_START = Buffer.from([0xff, 0xda]);

/** Whether a JPEG has more passes than we take: the library's time limit only starts to count after the last. */
function tooManyScans(b: Buffer): boolean {
  let scans = 0;
  for (let at = b.indexOf(SCAN_START); at !== -1; at = b.indexOf(SCAN_START, at + 2)) {
    if (++scans > L.maxJpegScans) return true;
  }
  return false;
}

/**
 * Our own small copy of what a store sent: a new WebP, without anything else
 * the file held. The first bytes decide before the image library opens it,
 * and the library itself reads only these three formats (lib/sharp.ts). Of
 * an animated one, the first frame. See-through parts become white.
 */
export async function makePicture(input: Buffer): Promise<Picture> {
  const format = formatOf(input);
  if (!format) throw new PictureRefused('not a PNG, JPEG or WebP image');
  if (format === 'jpeg' && tooManyScans(input)) throw new PictureRefused('a JPEG in too many passes');
  const sharp = await loadSharp();
  const open = () => sharp(input, { limitInputPixels: L.maxInputPixels, failOn: 'error', pages: 1 })
    .timeout({ seconds: L.decodeTimeoutSeconds });

  const meta = await open().metadata();
  if (meta.format !== format) throw new PictureRefused('not the kind of image it starts as');
  if (Math.min(meta.width, meta.height) < L.minEdge) throw new PictureRefused('too small');

  for (const quality of [80, 50]) {
    const { data, info } = await open()
      .rotate() // apply the EXIF turn before it goes
      .resize({ width: L.outputMaxEdge, height: L.outputMaxEdge, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    if (data.length <= L.outputMaxBytes) return { data, width: info.width, height: info.height };
  }
  throw new PictureRefused('still too large when made small');
}
