import { contentBefore, valueAfter } from './page-scan.js';

export function extractFromOpenGraph(html: string): number | null {
  const property = /property=["'](?:og:price:amount|product:price:amount)["']/gi;
  const readers = [
    () => valueAfter(html, /meta/gi, property),
    () => contentBefore(html, /meta/gi, property),
  ];

  for (const read of readers) {
    const parsed = parseFloat(read() ?? '');
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }

  return null;
}
