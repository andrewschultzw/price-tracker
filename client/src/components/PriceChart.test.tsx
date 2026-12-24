import { cloneElement, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { PriceRecord } from '../types';
import PriceChart from './PriceChart';

// The real chart, given a phone's width: jsdom has no layout. Made-up data only.
const WIDTH = 330;
vi.mock('recharts', async original => ({
  ...(await original<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactElement }) => cloneElement(children as ReactElement<{ width: number; height: number }>, { width: WIDTH, height: 280 }),
}));

const A = 'https://shop.example/kettle';
const B = 'https://store.example/kettle';
const HOUR = 3600000;
/** `n` readings, `step` hours apart, the first `from` hours in. */
const readings = (n: number, seller_url: string | null, { step = 6, from = 0, price = 50 } = {}) =>
  Array.from({ length: n }, (_, i) => ({
    id: from * 1000 + i, tracker_id: 1, price: price + (i % 3), currency: 'USD', seller_url,
    scraped_at: new Date(Date.UTC(2026, 0, 1) + (from + i * step) * HOUR).toISOString().slice(0, 19).replace('T', ' '),
  })) as PriceRecord[];
const draw = (data: PriceRecord[], threshold?: number) => render(<PriceChart data={data} threshold={threshold} />).container;
const dots = (c: HTMLElement) => c.querySelectorAll('.recharts-line-dot').length;
/** Where each line's points are, left to right. */
const xs = (c: HTMLElement) => [...c.querySelectorAll('.recharts-line-curve')]
  .map(line => [...line.getAttribute('d')!.matchAll(/(-?[\d.]+),(-?[\d.]+)(?=[A-Z]|$)/g)].map(m => Number(m[1])));

describe('dots', () => {
  it('mark each reading on a short line, and none on a long one', () => {
    expect(dots(draw(readings(20, A)))).toBe(20);
    expect(dots(draw(readings(120, A)))).toBe(0);
  });

  it("show a new store's only reading beside a long line", () => {
    expect(dots(draw([...readings(120, A), ...readings(1, B, { from: 721, price: 40 })]))).toBe(1);
  });
});

describe('the time line', () => {
  it('is to scale: a gap in the readings is a gap on the chart', () => {
    const [line] = xs(draw([...readings(2, A, { step: 24 }), ...readings(1, A, { from: 240 })]));
    expect(line).toHaveLength(3);
    expect((line[1] - line[0]) / (line[2] - line[0])).toBeCloseTo(0.1, 1);
  });

  it("starts at the first reading drawn: a removed store's have no line", () => {
    const alone = xs(draw(readings(5, A, { step: 24, from: 1000 })));
    const after = xs(draw([...readings(40, null, { step: 24, price: 500 }), ...readings(5, A, { step: 24, from: 1000 })]));
    expect(after).toEqual(alone);
  });

  it('readings with no store at all are still drawn', () => {
    expect(dots(draw(readings(5, null)))).toBe(5);
  });
});

it('marks where the link was changed, with room for the words', () => {
  const c = draw([...readings(20, null, { step: 24 }).map(r => ({ ...r, replaced_by_url: A })), ...readings(2, A, { step: 24, from: 480 })]);
  expect(xs(c)[0]).toHaveLength(22);
  const label = [...c.querySelectorAll('text')].find(t => t.textContent === 'Link changed')!;
  // Near the right edge, so it ends there.
  expect(label.getAttribute('text-anchor')).toBe('end');
  expect(draw(readings(20, A)).textContent).not.toContain('Link changed');
});

describe('the target', () => {
  it.each([[49], [50], [51], [52.9], [53]])('at %d, its label starts inside the chart', target => {
    const c = draw(readings(20, A), target);
    const label = [...c.querySelectorAll('text')].find(t => t.textContent?.startsWith('Target'))!;
    const line = c.querySelector('.recharts-reference-line-line')!;
    expect(label.getAttribute('text-anchor')).toBe('start');
    const x = Number(label.getAttribute('x'));
    expect(x).toBeGreaterThanOrEqual(Number(line.getAttribute('x1')));
    // Room for its longest words, at about 7 px a letter.
    expect(x + 7 * label.textContent!.length).toBeLessThan(WIDTH);
    // Its baseline: nearly a line of text down, or the letters are cut off.
    expect(Number(label.getAttribute('y'))).toBeGreaterThanOrEqual(9);
  });
});
