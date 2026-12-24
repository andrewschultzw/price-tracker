import { describe, it, expect, beforeEach } from 'vitest';
import {
  PREVIEW_TTL_MS, forgetPreview, rememberPreview, takePreview, _resetPreviewsForTests, _previewCountForTests,
} from './preview-cache.js';

const outcome = (price: number) => ({ price, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://shop.example/p' });

beforeEach(() => _resetPreviewsForTests());

describe('preview cache', () => {
  it('keeps at most 500 previews, dropping the oldest first', () => {
    for (let i = 0; i < 600; i++) rememberPreview(1, `https://shop.example/p/${i}`, null, outcome(i), 1_000);
    expect(_previewCountForTests()).toBe(500);
    expect(takePreview(1, 'https://shop.example/p/0', null, 1_000)).toBeNull();
    expect(takePreview(1, 'https://shop.example/p/599', null, 1_000)).toMatchObject({ price: 599 });
  });

  it('drops expired previews when a new one arrives', () => {
    rememberPreview(1, 'https://shop.example/a', null, outcome(1), 1_000);
    rememberPreview(1, 'https://shop.example/b', null, outcome(2), 1_000 + PREVIEW_TTL_MS + 1);
    expect(_previewCountForTests()).toBe(1);
  });

  it('a newer preview of the same page replaces the older one', () => {
    rememberPreview(1, 'https://shop.example/a', null, outcome(1), 1_000);
    rememberPreview(1, 'https://shop.example/a', '', outcome(2), 2_000);
    expect(takePreview(1, 'https://shop.example/a', undefined, 2_000)).toMatchObject({ price: 2 });
  });

  it("each condition has its own preview: another offer's price is never handed out", () => {
    const u = 'https://shop.example/a';
    rememberPreview(1, u, null, outcome(249), 1_000);
    rememberPreview(1, u, null, outcome(216), 1_000, 'refurb');
    forgetPreview(1, u, null, 'open_box');
    expect(takePreview(1, u, null, 1_000, 'warehouse')).toBeNull();
    expect(takePreview(1, u, null, 1_000, 'refurb')).toMatchObject({ price: 216 });
    expect(takePreview(1, u, null, 1_000)).toMatchObject({ price: 249 });
  });

  it('a clock that went backwards does not hand out a preview', () => {
    rememberPreview(1, 'https://shop.example/a', null, outcome(1), 5_000);
    expect(takePreview(1, 'https://shop.example/a', null, 4_000)).toBeNull();
  });
});
