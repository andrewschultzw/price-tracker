import { afterEach, expect, it, vi } from 'vitest';
import { getPriceHistory } from './api';

afterEach(() => { vi.unstubAllGlobals(); });

it('the chart asks for a thinned history, for a range or for all of it', async () => {
  const asked: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    asked.push(String(url));
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  await getPriceHistory(7, '365d');
  await getPriceHistory(7);
  expect(asked).toEqual(['/api/trackers/7/prices?thin=1&range=365d', '/api/trackers/7/prices?thin=1']);
});
