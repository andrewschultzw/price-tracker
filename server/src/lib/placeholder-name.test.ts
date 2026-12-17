import { describe, it, expect } from 'vitest';
import { isPlaceholderName, publicDisplayName, usableScrapedTitle } from './placeholder-name.js';

// All ids and names are made up.
describe('isPlaceholderName', () => {
  it('matches "<Store> Product <ASIN or ISBN-10>" only', () => {
    expect(isPlaceholderName('Amazon Product B0EXAMPLE1')).toBe(true);
    expect(isPlaceholderName('Walmart Product B0EXAMPLE1')).toBe(true);
    expect(isPlaceholderName('Amazon Product 012345678X')).toBe(true);
    expect(isPlaceholderName('  Amazon Product B0EXAMPLE1  ')).toBe(true);
  });

  it('never matches a name a person could have typed', () => {
    for (const name of [
      'Amazon Product',
      'Amazon Product Review Kit',
      'Amazon Product B0EXAMPLE', // 9 characters
      'Amazon Product B0EXAMPLE12', // 11 characters
      'My Amazon Product B0EXAMPLE1', // extra words in front
      'amazon product b0example1', // lower case
      'Lenovo Product 21HD003MUS', // a part number is not an ASIN
      'Walmart Product 5012345678', // ten digits is an ASIN form for Amazon only
      'Sony WH-1000XM5',
      '',
    ]) {
      expect(isPlaceholderName(name), name).toBe(false);
    }
    expect(isPlaceholderName(null)).toBe(false);
    expect(isPlaceholderName(undefined)).toBe(false);
  });
});

describe('publicDisplayName', () => {
  it('replaces a placeholder with a plain label that carries no product id', () => {
    expect(publicDisplayName('Amazon Product B0EXAMPLE1')).toBe('Amazon product (name not available)');
  });

  it('leaves a real name untouched', () => {
    expect(publicDisplayName('Example Widget 3000')).toBe('Example Widget 3000');
  });
});

describe('usableScrapedTitle', () => {
  it('keeps a real title, collapsing whitespace', () => {
    expect(usableScrapedTitle('  Example   Widget\n 3000 ')).toBe('Example Widget 3000');
  });

  it('caps the length like a name from the API', () => {
    expect(usableScrapedTitle('x'.repeat(500))).toHaveLength(200);
  });

  it('removes control, zero-width and bidi characters', () => {
    const bidi = String.fromCharCode(0x202e);
    const zeroWidth = String.fromCharCode(0x200b);
    const bell = String.fromCharCode(7);
    expect(usableScrapedTitle(`Example${bidi} Widget${zeroWidth} 3000${bell}`)).toBe('Example Widget 3000');
  });

  it('removes bidi isolates, tag characters, variation selectors and soft hyphens, keeps the joiner', () => {
    const isolate = String.fromCodePoint(0x2066);
    const tagA = String.fromCodePoint(0xe0041);
    const selector = String.fromCodePoint(0xfe0f);
    const soft = String.fromCodePoint(0xad);
    const joiner = String.fromCodePoint(0x200d);
    expect(usableScrapedTitle(`Example${isolate} Wid${soft}get${tagA}${selector} 3000`)).toBe('Example Widget 3000'); // a word they sit inside stays whole
    expect(usableScrapedTitle(`Pair${joiner}ed`)).toBe(`Pair${joiner}ed`);
  });

  it('caps by whole code points, within 200 UTF-16 units', () => {
    const t = usableScrapedTitle('a'.repeat(199) + String.fromCodePoint(0x1f600))!;
    expect(t).toBe('a'.repeat(199)); // the emoji (2 units) would make 201
    expect(usableScrapedTitle(String.fromCodePoint(0x1f600).repeat(150))!.length).toBeLessThanOrEqual(200);
  });

  it('refuses generic error-page titles, bare URLs, placeholders and too-short text', () => {
    for (const t of ['Amazon.com', 'Robot Check', 'Access Denied', 'Just a moment...', 'https://example.com/x', 'Amazon Product B0EXAMPLE1', 'ab', '', null, undefined]) {
      expect(usableScrapedTitle(t), String(t)).toBeNull();
    }
  });
});
