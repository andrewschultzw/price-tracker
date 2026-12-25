import { describe, it, expect } from 'vitest';
import {
  Ahead, balancedDiv, contentBefore, firstTag, insideTag, jsonLdTexts, plainTitle, productPriceDiv, spanText,
  textAfterTagWith, textOfFirst, valueAfter, withoutParts, withoutTags,
} from './page-scan.js';
import { extractFromMicrodata } from './microdata.js';
import { extractFromOpenGraph } from './opengraph.js';
import { extractFromCssPatterns } from './css-patterns.js';
import { extractFromRegex } from './regex.js';
import { extractFromJsonLd, jsonLdHasOnlyOtherProducts } from './jsonld.js';
import { extractAvailability } from './availability.js';
import { extractProductPicture } from './product-picture.js';
import { extractProductTitle } from './product-title.js';
import { isBotCheckPage } from '../browser.js';
import { classifyBoxPage } from '../../scheduler/browser-box.js';
import { AI_FALLBACK_TEXT_CAP, htmlToVisibleText } from '../ai-fallback.js';

describe('Ahead', () => {
  /** Counts its searches. */
  class Counted extends RegExp {
    searches = 0;
    override exec(text: string): RegExpExecArray | null {
      this.searches++;
      return super.exec(text);
    }
  }

  it('keeps what it found until the place has passed it', () => {
    const b = new Counted('b', 'g');
    const ahead = new Ahead('aaabaab', b);
    expect([0, 1, 2, 3].map(place => ahead.from(place)?.index)).toEqual([3, 3, 3, 3]);
    expect(b.searches).toBe(1);
    expect(ahead.from(4)?.index).toBe(6);
    expect(b.searches).toBe(2);
  });

  it("doesn't look again once there is no more", () => {
    const b = new Counted('b', 'g');
    const ahead = new Ahead('aaaa', b);
    expect([0, 1, 2].map(place => ahead.from(place))).toEqual([null, null, null]);
    expect(b.searches).toBe(1);
  });
});

describe('tags and their text', () => {
  it('finds the first tag of a kind that has the attribute', () => {
    const html = '<div class="a"><p id="x"><DIV class="b" id="x">';
    expect(firstTag(html, /<div/gi, /id="x"/i)).toEqual({ index: 25, end: 47, text: '<DIV class="b" id="x">' });
    expect(firstTag(html, /<div/gi, /id="y"/i)).toBeNull();
  });

  it("takes the first span with nothing but text, not an empty one or one with tags in it", () => {
    const a = /class="p"/i;
    expect(spanText('<span class="p"></span><span class="p"><b>1</b></span><span class="p">$2</span>', a)).toBe('$2');
    expect(spanText('<span class="p">$2', a)).toBeNull();
  });

  it("the page's title is the first plain one, an empty one too", () => {
    expect(plainTitle('<title><b>x</b></title><title lang="en">Lamp</title>')).toBe('Lamp');
    expect(plainTitle('<title></title><title>Lamp</title>')).toBe('');
    expect(plainTitle('<p>no title</p>')).toBe('');
  });

  it('what a tag holds, tags and all, unless its end is too far', () => {
    const html = '<span id="n">one <b>two</b></span><span id="n">3</span>';
    expect(insideTag(html, /<span\b/gi, /id="n"/, /<\/span>/gi)).toBe('one <b>two</b>');
    expect(insideTag(html, /<span\b/gi, /id="n"/, /<\/span>/gi, 5)).toBe('3');
    expect(insideTag('<span id="n">one', /<span\b/gi, null, /<\/span>/gi)).toBeNull();
  });

  it('the text after a tag with the attribute', () => {
    const a = /itemprop="price"/gi;
    expect(textAfterTagWith('<i itemprop="price"><b>1</b><i itemprop="price">2</i>', a)).toBe('2');
    expect(textAfterTagWith('<i itemprop="price">2', a)).toBeNull();
  });

  it('the text after the first tag with a class word or an id', () => {
    expect(textOfFirst('<p class="price-old">1</p><p class="big price">2</p>', 'class', 'price')).toBe('2');
    expect(textOfFirst('<p id="price-old">1</p><p id="Price"></p><p id="price">2</p>', 'id', 'price')).toBe('2');
    expect(textOfFirst('<p class="prices">1</p>', 'class', 'price')).toBeNull();
    expect(textOfFirst(`<p id="price">${'1'.repeat(60)}</p>`, 'id', 'price')).toBe('1'.repeat(50));
  });
});

describe('meta tags', () => {
  const key = /property="k"/gi;
  it('reads the value after the key, within one tag', () => {
    expect(valueAfter('<meta property="k"><meta content="other"><meta property="k" content="a > b">', /<meta/gi, key)).toBe('a > b');
    expect(valueAfter('<meta property="k" content="">', /<meta/gi, key)).toBeNull();
    expect(valueAfter('<meta property="k" content="1" content="2">', /<meta/gi, key)).toBe('2');
  });

  it('wants something between the parts when asked to', () => {
    expect(valueAfter('<meta property="k"content="1">', /<meta/gi, key)).toBe('1');
    expect(valueAfter('<meta property="k"content="1">', /<meta/gi, key, 1)).toBeNull();
    expect(contentBefore('<meta content="1"property="k">', /<meta/gi, key)).toBe('1');
    expect(contentBefore('<meta content="1"property="k">', /<meta/gi, key, 1)).toBeNull();
  });

  it('reads the value before the key, within one tag', () => {
    expect(contentBefore('<meta content="other"><meta content="a > b" property="k">', /<meta/gi, key)).toBe('a > b');
    expect(contentBefore('<meta content="other"><i property="k">', null, key)).toBeNull();
  });
});

describe('parts of a page', () => {
  it('a div up to its own end', () => {
    const html = '<div id="a"><div>1</div>2</div>3</div>';
    const whole = '<div id="a"><div>1</div>2</div>';
    expect(balancedDiv(html, firstTag(html, /<div/gi, /id="a"/)!)).toBe(whole);
    expect(balancedDiv('<div id="a"><div>1</div>', { index: 0, end: 12 })).toBeNull();
    expect(productPriceDiv('<div class="product-prices">0</div><div class="x product-price"><div>1</div></div>'))
      .toBe('<div class="x product-price"><div>1</div></div>');
  });

  it('the JSON-LD scripts, each on its own', () => {
    const html = '<script>1</script><script type="application/ld+json">2</script><SCRIPT id=a type=\'application/ld+json\'>3</SCRIPT><script type="application/ld+json">4';
    expect([...jsonLdTexts(html)]).toEqual(['2', '3']);
    expect([...jsonLdTexts('<scriptype="application/ld+json">1</script>')]).toEqual([]);
  });

  it('leaves out parts and tags, a space for each', () => {
    const closing = (m: RegExpExecArray) => new RegExp(`</${m[1]}>`, 'gi');
    expect(withoutParts('a<nav>b</NAV>c<svg>d<nav>e</nav>f', /<(nav|svg)/gi, closing)).toBe('a c<svg>d f');
    expect(withoutTags('a<b>c</b><>d< e')).toBe('a c <>d< e');
  });
});

describe('long pages', () => {
  const LAMP = 'https://shop.example/p/lamp';
  const readers = [
    extractFromMicrodata, extractFromOpenGraph, extractFromCssPatterns, extractFromRegex, extractFromJsonLd,
    extractProductTitle, jsonLdHasOnlyOtherProducts, extractAvailability,
    (h: string) => extractProductPicture(h, LAMP, true), (h: string) => isBotCheckPage(h, LAMP),
    (h: string) => classifyBoxPage(h, LAMP, 200) !== 'ok',
  ];
  it.each(['<title>', '<meta ', '<div ', '<span ', '<script type="application/ld+json">', '<i itemprop="price">', 'itemprop="price" ', 'content="a" '])('reads a long page in one pass: %s', piece => {
    const html = piece.repeat(Math.floor(1_000_000 / piece.length));
    for (const read of readers) expect(read(html) || null).toBeNull();
    expect(htmlToVisibleText(html).length).toBeLessThanOrEqual(AI_FALLBACK_TEXT_CAP);
  });
});
