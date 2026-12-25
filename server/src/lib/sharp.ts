/**
 * The image library, for the feedback screenshots and the product pictures.
 * Loaded on first use, not at startup: if its native build were missing on a
 * server, only pictures would fail (logged), not the whole app.
 *
 * It may read PNG, JPEG and WebP from memory and nothing else: every other
 * reader it has (SVG, GIF, TIFF, AVIF, files, ...) is switched off for the
 * whole process, whatever a file says it is.
 */
type Sharp = import('sharp').SharpConstructor;

let loading: Promise<Sharp> | null = null;

export function loadSharp(): Promise<Sharp> {
  loading ??= import('sharp').then(({ default: sharp }) => {
    sharp.block({ operation: ['VipsForeignLoad'] });
    sharp.unblock({ operation: ['VipsForeignLoadPngBuffer', 'VipsForeignLoadJpegBuffer', 'VipsForeignLoadWebpBuffer'] });
    return sharp;
  }).catch(err => {
    loading = null; // allow a later retry
    throw err;
  });
  return loading;
}
