import { deflateSync, crc32 } from 'zlib';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadSharp } from '../lib/sharp.js';
import { PictureRefused } from './fetch.js';
import { makePicture } from './image.js';
import { PICTURE_LIMITS as L } from './limits.js';

const picture = (width: number, height: number, background: sharp.Color = '#c03020') =>
  sharp({ create: { width, height, channels: 4, background } });

/** A PNG that says it is this big and holds next to nothing. */
function pngClaiming(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc(1000))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Made before the library's other readers are switched off; writing stays possible.
let gif: Buffer, tiff: Buffer, avif: Buffer;
beforeAll(async () => {
  gif = await picture(100, 100).gif().toBuffer();
  tiff = await picture(100, 100).tiff().toBuffer();
  avif = await picture(100, 100).avif().toBuffer();
});

describe('makePicture', () => {
  it.each(['png', 'jpeg', 'webp'] as const)('a %s becomes a WebP of at most 480 pixels', async format => {
    const made = await makePicture(await picture(1200, 600).toFormat(format).toBuffer());
    expect(made).toMatchObject({ width: 480, height: 240 });
    expect((await sharp(made.data).metadata()).format).toBe('webp');
  });

  it('a small one keeps its size', async () => {
    expect(await makePicture(await picture(60, 90).png().toBuffer())).toMatchObject({ width: 60, height: 90 });
  });

  it('drops what else the file held, and applies its turn', async () => {
    const made = await makePicture(await picture(200, 100).jpeg()
      .withExif({ IFD0: { Copyright: 'made-up' }, IFD3: { GPSLatitude: '1/1 2/1 3/1' } }).withMetadata({ orientation: 6 }).toBuffer());
    expect(made).toMatchObject({ width: 100, height: 200 });
    const meta = await sharp(made.data).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    expect(made.data.includes('made-up')).toBe(false);
  });

  it('see-through parts become white', async () => {
    const made = await makePicture(await picture(100, 100, { r: 0, g: 0, b: 0, alpha: 0 }).png().toBuffer());
    const { data, info } = await sharp(made.data).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(3);
    expect(Math.min(...data.subarray(0, 3))).toBeGreaterThan(250);
  });

  it('takes the first frame of an animated WebP', async () => {
    const frames = await Promise.all(['#ff0000', '#0000ff', '#00ff00'].map(c => picture(100, 100, c).png().toBuffer()));
    const animated = await sharp(frames, { join: { animated: true } }).webp({ loop: 0 }).toBuffer();
    expect((await sharp(animated, { pages: -1 }).metadata()).pages).toBe(3);
    const made = await makePicture(animated);
    expect(made).toMatchObject({ width: 100, height: 100 });
    expect((await sharp(made.data).metadata()).pages ?? 1).toBe(1);
    const [r, , b] = await sharp(made.data).raw().toBuffer();
    expect(r).toBeGreaterThan(200);
    expect(b).toBeLessThan(50);
  });

  it('refuses every other kind, whatever it is', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>');
    for (const other of [svg, gif, tiff, avif, Buffer.from('<!doctype html><title>Sorry</title>'), Buffer.alloc(0), Buffer.alloc(5000)]) {
      await expect(makePicture(other)).rejects.toThrow('not a PNG, JPEG or WebP image');
    }
  });

  it('the library itself reads nothing else either', async () => {
    const lib = await loadSharp();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>');
    for (const other of [svg, gif, tiff, avif]) await expect(lib(other).metadata()).rejects.toThrow(/unsupported image format/);
  });

  it('refuses one that only starts like a picture, and one cut off', async () => {
    const start = Buffer.from('89504e470d0a1a0a', 'hex');
    await expect(makePicture(Buffer.concat([start, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]))).rejects.toThrow();
    for (const format of ['png', 'jpeg', 'webp'] as const) {
      const whole = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 30 } } })
        .toFormat(format).toBuffer();
      await expect(makePicture(whole.subarray(0, whole.length / 2)), format).rejects.toThrow();
    }
  });

  it('refuses too many pixels before it unpacks them', async () => {
    const bomb = pngClaiming(20_000, 20_000);
    expect(bomb.length).toBeLessThan(1000);
    await expect(makePicture(bomb)).rejects.toThrow(/pixel limit/);
  });

  it('refuses a JPEG written in very many passes, and takes an ordinary one', async () => {
    const jpeg = await picture(300, 300).jpeg({ progressive: true }).toBuffer();
    expect(await makePicture(jpeg)).toMatchObject({ width: 300, height: 300 });
    const scan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
    const [head, scans] = [jpeg.subarray(0, scan), jpeg.subarray(scan, -2)];
    const many = Buffer.concat([head, ...Array<Buffer>(100).fill(scans), jpeg.subarray(-2)]);
    await expect(makePicture(many)).rejects.toThrow('too many passes');
  });

  it('refuses a tracking dot, or a line', async () => {
    for (const [w, h] of [[1, 1], [49, 400], [400, 49]]) {
      await expect(makePicture(await picture(w, h).png().toBuffer())).rejects.toBeInstanceOf(PictureRefused);
    }
  });

  it('even the hardest picture stays under the limit on disk', async () => {
    const noise = await sharp({ create: { width: 2000, height: 2000, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 60 } } })
      .jpeg({ quality: 95 }).toBuffer();
    expect((await makePicture(noise)).data.length).toBeLessThanOrEqual(L.outputMaxBytes);
  });
});
