import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetStoreGapForTests, lineWaitMs, noteLoad, previewTurn, takeLineTurn, TooManyPreviewsError,
} from './store-gap.js';

const A = 'https://shop.example/kettle';
const A2 = 'https://www.shop.example/lamp';
const B = 'https://other.example/chair';
const going = new AbortController().signal;

/** Whether the promise has settled by now, without waiting for it. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  _resetStoreGapForTests();
});
afterEach(() => vi.useRealTimers());

describe('a preview', () => {
  it('does not wait when nothing of the store was loaded lately', async () => {
    noteLoad(A);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await settled(previewTurn(A2, 1))).toBe(true);
    expect(await settled(previewTurn(B, 1))).toBe(true);
  });

  it('waits out five seconds after another load of the same store', async () => {
    noteLoad(A);
    const p = previewTurn(A2, 1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(await settled(p)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled(p)).toBe(true);
  });

  it('is not held up by checks that keep coming after it', async () => {
    noteLoad(A);
    const p = previewTurn(A, 1);
    await vi.advanceTimersByTimeAsync(3_000);
    noteLoad(A);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await settled(p)).toBe(true);
  });

  it('gets one turn each, five seconds apart, in the order they came', async () => {
    const order: number[] = [];
    const all = [1, 2, 3].map(u => previewTurn(A, u).then(() => { order.push(u); }));
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual([1]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(order).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(order).toEqual([1, 2, 3]);
    await Promise.all(all);
  });

  it('is refused when the same user has three waiting, and only then', async () => {
    noteLoad(A);
    const waiting = [previewTurn(A, 1), previewTurn(A, 1), previewTurn(A, 1)];
    await expect(previewTurn(B, 1)).rejects.toThrow(TooManyPreviewsError);
    expect(await settled(previewTurn(B, 2))).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    await Promise.all(waiting);
    expect(await settled(previewTurn(B, 1))).toBe(true);
  });

  it('of something that is no address waits for nothing', async () => {
    expect(await settled(previewTurn('nonsense', 1))).toBe(true);
    expect(await settled(previewTurn('nonsense', 1))).toBe(true);
  });
});

describe('a line of many', () => {
  it('waits for five seconds since the last load of its store, whoever asked', async () => {
    const since = Date.now();
    noteLoad(A);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lineWaitMs(A2, since)).toBe(4_000);
    expect(lineWaitMs(B, since)).toBe(0);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(await takeLineTurn(A, since, going)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await takeLineTurn(A, since, going)).toBe(true);
    expect(await takeLineTurn(A2, since, going)).toBe(false);
  });

  it("a store's short links and other countries' sites are the same store", () => {
    noteLoad('https://a.co/d/made-up');
    expect(lineWaitMs('https://www.amazon.com/dp/B0MADEUP01', Date.now())).toBe(5_000);
    expect(lineWaitMs('https://amzn.to/made-up', Date.now())).toBe(5_000);
  });

  it('lets a waiting preview go first', async () => {
    noteLoad(A);
    const p = previewTurn(A, 1);
    await vi.advanceTimersByTimeAsync(1_000);
    const since = Date.now();
    expect(lineWaitMs(A, since)).toBe(5_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await p;
    expect(lineWaitMs(A, since)).toBe(5_000);
  });

  it('is asked for no later than the end of its minute', () => {
    const since = Date.now();
    noteLoad(A, since + 59_000);
    expect(lineWaitMs(A, since, since + 59_500)).toBe(500);
    expect(lineWaitMs(A, since, since + 60_000)).toBe(0);
  });

  it('after its minute takes the very next turn, before previews that keep coming', async () => {
    const since = Date.now() - 60_000;
    const order: string[] = [];
    await previewTurn(A, 1);
    const early = previewTurn(A, 2).then(() => { order.push('preview'); }); // already waiting
    const mine = takeLineTurn(A, since, going).then(ok => { order.push(`line ${ok}`); });
    const later = previewTurn(A, 3).then(() => { order.push('preview'); });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['line true']);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(order).toEqual(['line true']); // and the gap is kept after it
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['line true', 'preview']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(order).toEqual(['line true', 'preview', 'preview']);
    await Promise.all([early, mine, later]);
  });

  it('after its minute waits for no check', async () => {
    noteLoad(A);
    expect(await settled(takeLineTurn(A, Date.now() - 60_000, going))).toBe(true);
  });

  it('stopped while it waits for its turn: no turn, and previews go on', async () => {
    await previewTurn(A, 1);
    const stop = new AbortController();
    const mine = takeLineTurn(A, Date.now() - 60_000, stop.signal);
    stop.abort();
    expect(await mine).toBe(false);
    const p = previewTurn(A, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await settled(p)).toBe(true);
  });
});
