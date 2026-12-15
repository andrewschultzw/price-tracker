/**
 * Screenshots for feedback: shrunk in the browser before upload so a phone
 * photo doesn't hit the size limit. The server re-checks and re-encodes
 * everything (and strips metadata); this is only to keep uploads small.
 */

export const SCREENSHOT_LIMITS = {
  count: 3,
  /** Longest edge after shrinking; the server's own cap is the same. */
  maxEdge: 2560,
  /** Whole request body, as the server checks it. */
  bodyMaxBytes: 12 * 1024 * 1024,
} as const;

export const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

export function isAcceptedImage(file: Blob): boolean {
  return (ACCEPTED_TYPES as readonly string[]).includes(file.type);
}

/** Fit (w, h) inside maxEdge x maxEdge, never enlarging. */
export function fitWithin(w: number, h: number, maxEdge: number = SCREENSHOT_LIMITS.maxEdge): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

/** Shrink an image file to fit maxEdge and return it as base64 (WebP, or JPEG where WebP can't be written). */
export async function prepareScreenshot(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas unavailable');
    ctx.drawImage(bitmap, 0, 0, width, height);
    const toBlob = (type: string) => new Promise<Blob | null>(r => canvas.toBlob(r, type, 0.85));
    let out = await toBlob('image/webp');
    // Browsers that can't write WebP hand back a PNG instead; JPEG is smaller.
    if (!out || out.type !== 'image/webp') out = await toBlob('image/jpeg');
    if (!out) throw new Error('could not encode the image');
    return blobToBase64(out);
  } finally {
    bitmap.close();
  }
}
