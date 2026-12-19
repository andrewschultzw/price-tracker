import { describe, it, expect, beforeEach } from 'vitest';
import {
  REFRESH_GRACE_MS, recordRotation, graceUserFor, rotationSuccessors, _resetRefreshGraceForTests, _refreshGraceSizeForTests,
} from './refresh-grace.js';

const exists = (live: string[]) => (h: string) => live.includes(h);

beforeEach(() => _resetRefreshGraceForTests());

describe('refresh grace window', () => {
  it('names the user while the successor exists, inside the window only', () => {
    recordRotation('old', 7, 'new', 1_000);
    expect(graceUserFor('old', exists(['new']), 1_000 + REFRESH_GRACE_MS)).toBe(7);
    expect(graceUserFor('old', exists(['new']), 1_000 + REFRESH_GRACE_MS + 1)).toBeNull();
    expect(graceUserFor('old', exists([]), 1_000)).toBeNull();
    expect(graceUserFor('never-rotated', exists(['new']), 1_000)).toBeNull();
  });

  it('follows a chain of rotations to a live token, for the same user only', () => {
    recordRotation('a', 7, 'b', 1_000);
    recordRotation('b', 7, 'c', 2_000);
    expect(graceUserFor('a', exists(['c']), 3_000)).toBe(7);
    _resetRefreshGraceForTests();
    recordRotation('a', 7, 'b', 1_000);
    recordRotation('b', 8, 'c', 2_000);
    expect(graceUserFor('a', exists(['c']), 3_000)).toBeNull();
  });

  it('is bounded: old entries go after the window, and the map never passes 1000', () => {
    for (let i = 0; i < 1500; i++) recordRotation(`h${i}`, 1, `s${i}`, 5_000);
    expect(_refreshGraceSizeForTests()).toBeLessThanOrEqual(1000);
    // The newest survive; the oldest were dropped.
    expect(graceUserFor('h1499', exists(['s1499']), 5_000)).toBe(1);
    expect(graceUserFor('h0', exists(['s0']), 5_000)).toBeNull();
    recordRotation('late', 1, 'x', 5_000 + REFRESH_GRACE_MS + 1);
    expect(_refreshGraceSizeForTests()).toBe(1);
  });

  it('a clock that went backwards does not open the window', () => {
    recordRotation('old', 7, 'new', 10_000);
    expect(graceUserFor('old', exists(['new']), 9_000)).toBeNull();
  });
});

describe('rotationSuccessors (logout)', () => {
  it('lists the chain of replacements, inside the window only', () => {
    recordRotation('a', 7, 'b', 1_000);
    recordRotation('b', 7, 'c', 2_000);
    expect(rotationSuccessors('a', 1_000 + REFRESH_GRACE_MS)).toEqual({ userId: 7, hashes: ['b', 'c'] });
    expect(rotationSuccessors('a', 1_000 + REFRESH_GRACE_MS + 1)).toBeNull();
    expect(rotationSuccessors('a', 500)).toBeNull();
    expect(rotationSuccessors('never-rotated', 1_000)).toBeNull();
  });

  it('follows a long chain up to five replacements', () => {
    const chain = ['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']
    for (let i = 0; i < chain.length - 1; i++) recordRotation(chain[i], 7, chain[i + 1], 1_000)
    expect(rotationSuccessors('h0', 1_000)).toEqual({ userId: 7, hashes: ['h1', 'h2', 'h3', 'h4', 'h5'] })
    expect(rotationSuccessors('h2', 1_000)?.hashes).toEqual(['h3', 'h4', 'h5', 'h6'])
  });

  it("stops at another user's rotation, and is bounded", () => {
    recordRotation('a', 7, 'b', 1_000);
    recordRotation('b', 8, 'c', 1_000);
    expect(rotationSuccessors('a', 1_000)).toEqual({ userId: 7, hashes: ['b'] });
    _resetRefreshGraceForTests();
    // A cycle can't loop forever.
    recordRotation('x', 7, 'y', 1_000);
    recordRotation('y', 7, 'x', 1_000);
    expect(rotationSuccessors('x', 1_000)?.hashes.length).toBeLessThanOrEqual(5);
  });
});
