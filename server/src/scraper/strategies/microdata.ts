import { contentBefore, textAfterTagWith, valueAfter } from './page-scan.js';

export function extractFromMicrodata(html: string): number | null {
  const itemprop = /itemprop=["']price["']/gi;
  const readers = [
    // itemprop="price" with a content attribute after it, or before it
    () => valueAfter(html, itemprop, null),
    () => contentBefore(html, null, itemprop),
    // itemprop="price" with text content
    () => textAfterTagWith(html, itemprop)?.replace(/[^0-9.]/g, ''),
  ];

  for (const read of readers) {
    const parsed = parseFloat(read() ?? '');
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }

  return null;
}
