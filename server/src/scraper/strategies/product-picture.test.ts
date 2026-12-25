import { describe, expect, it, vi } from 'vitest';
import { extractFromHtml } from '../extractor.js';
import { tryShopifyProduct } from '../shopify.js';
import { extractProductPicture } from './product-picture.js';

// Made-up pages only.
const PAGE = 'https://shop.example/p/lamp';
const ld = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const product = (more: object = {}) => ({ '@type': 'Product', name: 'Lamp', offers: { '@type': 'Offer', price: '45.00' }, ...more });
const share = '<meta property="og:image" content="https://cdn.shop.example/share.jpg">';
const own = (html: string, sharing = true) => extractProductPicture(html, PAGE, sharing);
const fromProduct = (url: string) => ({ url, fromProduct: true });
const A = 'https://cdn.shop.example/a.jpg';

describe('extractProductPicture', () => {
  it.each([
    ['an address', A],
    ['a list', [A, 'https://cdn.shop.example/b.jpg']],
    ['an ImageObject', { '@type': 'ImageObject', url: A }],
    ['a list of ImageObjects', [{ '@type': 'ImageObject', contentUrl: A }]],
    ['no scheme', '//cdn.shop.example/a.jpg'],
  ])('the product data\'s image: %s', (_what, image) => {
    expect(own(ld(product({ image })) + share)).toEqual(fromProduct(A));
  });

  it('an address relative to the page', () => {
    expect(own(ld({ '@graph': [{ '@type': 'WebPage' }, product({ image: '/img/a.jpg' })] }))).toEqual(fromProduct('https://shop.example/img/a.jpg'));
  });

  it('never a recommended product\'s, nor a second product\'s', () => {
    const rec = product({ name: 'Mug', image: 'https://cdn.shop.example/other.jpg' });
    expect(own(ld({ '@type': 'ItemList', itemListElement: [rec] }))).toBeNull();
    expect(own(ld(product({ isRelatedTo: [rec] })))).toBeNull();
    expect(own(ld([product(), rec]))).toBeNull();
  });

  it('of several products, the one that names this page, else none', () => {
    const MUG = 'https://cdn.shop.example/mug.jpg';
    const mug = { '@type': 'Product', name: 'Mug', image: MUG };
    const lamp = product({ image: A });
    const named = { ...lamp, url: '/p/lamp?colour=red' };
    expect(own(ld([{ ...mug, url: '/p/mug' }, named]))).toEqual(fromProduct(A));
    expect(own(ld({ '@type': 'Review', itemReviewed: mug }) + ld(named))).toEqual(fromProduct(A));
    expect(own(ld([{ ...mug, url: '/p/mug' }, lamp]))).toEqual(fromProduct(A));
    expect(own(ld([mug, lamp]))).toBeNull();
    expect(own(ld({ ...mug, url: '/p/mug' }))).toBeNull();
    expect(own(ld({ ...mug, '@id': 'https://shop.example/p/mug#product' }))).toBeNull();
    expect(own(ld({ ...mug, url: 'https://other.example/p/lamp' }))).toBeNull();
    expect(own(ld(Array(201).fill(lamp)))).toBeNull();
    // The address decides, not the id beside it.
    expect(own(ld({ ...mug, url: '/p/mug', '@id': `${PAGE}#related-1` }))).toBeNull();
    // One page for all of a store's products, told apart by the query.
    expect(own(ld([{ ...mug, url: '/p/lamp?id=2' }, { ...lamp, url: '/p/lamp?id=1' }]))).toBeNull();
    // Not the other products' data, but still the picture the page gives for itself.
    expect(own(ld([mug, lamp]) + share)).toEqual({ url: 'https://cdn.shop.example/share.jpg', fromProduct: false });
  });

  it('one product written down twice is one product', () => {
    for (const copy of [{ name: 'Lamp' }, { name: ' lamp ' }, {}]) {
      expect(own(ld({ '@type': 'Product', ...copy, aggregateRating: {} }) + ld(product({ image: A })))).toEqual(fromProduct(A));
    }
  });

  it('the same page written another way is still this page', () => {
    for (const [page, more] of [
      ['https://shop.example/collections/sale/products/lamp', { url: 'https://www.shop.example/products/lamp/' }],
      ['https://shop.example/p/lamp', { url: '/en/p/Lamp' }],
      ['https://m.shop.example/p/lamp', { url: 'https://shop.example/p/lamp' }],
      ['https://shop.example/p/lamp?variant=1&from=mail', { url: '/p/lamp?variant=2' }],
      ['https://shop.example/product.php?id=1', { url: '/product.php?id=1' }],
      ['https://shop.example/p/lamp', { '@id': '#product' }],
      ['https://shop.example/p/lamp', { '@id': 'https://shop.example/#product-7' }],
      ['https://shop.example/p/lamp', { '@id': 'sku-7' }],
    ] as const) {
      expect(extractProductPicture(ld(product({ image: A, ...more })), page, false)).toEqual(fromProduct(A));
    }
    expect(extractProductPicture(ld(product({ image: A, url: '/product.php?id=2' })), 'https://shop.example/product.php?id=1', false)).toBeNull();
    // The same last word isn't enough.
    expect(extractProductPicture(ld(product({ image: A, url: '/mug/details' })), 'https://shop.example/lamp/details', false)).toBeNull();
  });

  it('else the picture for sharing, whichever way round it is written', () => {
    const found = { url: 'https://cdn.shop.example/share.jpg?w=9&h=9', fromProduct: false };
    expect(own('<meta property="og:image" content="https://cdn.shop.example/share.jpg?w=9&amp;h=9">')).toEqual(found);
    expect(own("<meta content='https://cdn.shop.example/share.jpg?w=9&amp;h=9' data-x name='og:image'/>")).toEqual(found);
    expect(own('<meta property="og:image:width" content="900"><meta property="og:image" content="">')).toBeNull();
    expect(own(share, false)).toBeNull();
  });

  it('Amazon\'s pages aren\'t read for pictures, whatever they hold', () => {
    const html = ld(product({ image: A })) + share + '<img id="landingImage" src="https://m.example/lamp.jpg">';
    for (const host of ['www.amazon.com', 'amazon.co.uk', 'www.amazon.de', 'smile.amazon.com', 'amzn.to', 'amzn.eu', 'a.co']) {
      expect(extractProductPicture(html, `https://${host}/dp/B0EXAMPLE1`, true), host).toBeNull();
    }
    expect(extractProductPicture(html, 'https://notamazon.example/dp/1', true)).toEqual(fromProduct(A));
  });

  it('nothing that isn\'t a web address, and never an error', () => {
    for (const image of ['data:image/png;base64,AAAA', 'javascript:alert(1)', 'file:///etc/hosts', `https://cdn.shop.example/${'a'.repeat(3000)}`, 7, null, {}, []]) {
      expect(own(ld(product({ image })))).toBeNull();
    }
    // No such character: left as it is, and the rest of the page is still read.
    expect(own('<meta property="og:image" content="https://cdn.shop.example/a.jpg?t=&#99999999999;">'))
      .toEqual({ url: 'https://cdn.shop.example/a.jpg?t=&#99999999999;', fromProduct: false });
    expect(own('<script type="application/ld+json">{nonsense</script>')).toBeNull();
    expect(own(`<script type="application/ld+json">${'['.repeat(50_000)}${']'.repeat(50_000)}</script>`)).toBeNull();
  });

  const block = (inner: string) => `<script type="application/ld+json">${inner}</script>`;
  const manyFields = (n: number) => Array.from({ length: n }, (_, i) => `${i.toString(36)}=1`).join('&');
  const slashes = `/a${'/'.repeat(300_000)}x`;
  it.each([
    ['open tags', '<meta '.repeat(500_000)],
    ['tags without an end', '<meta property="og:image" '.repeat(150_000)],
    ['one tag full of attributes', `<meta ${'property="og:image" content=\''.repeat(100_000)}>`],
    ['open scripts', '<script '.repeat(400_000)],
    ['scripts that never end', '<script type="application/ld+json">'.repeat(100_000)],
    ['many scripts', block('{}').repeat(80_000)],
    ['long addresses', ld(Array(10).fill(product({ url: slashes, '@id': slashes, image: slashes })))],
    ['many query fields', ld(Array(200).fill(product({ url: `/p/lamp?${manyFields(400)}` })))],
    ['many products, deep down', block('[1,'.repeat(1_500) + Array(60_000).fill('{"@type":"Product","name":"Lamp"}').join() + ']'.repeat(1_500))],
    ['one very long list', block(`[${'1,'.repeat(6_000_000)}1]`)],
    ['one object of very many keys', block(`{${Array.from({ length: 300_000 }, (_, i) => `"k${i}":1`).join()}}`)],
    ['many pictures', ld(product({ image: Array(60_000).fill('https://cdn.shop.example/a.jpg') }))],
  ])('a page made to keep it busy doesn\'t: %s', (_what, html) => {
    const from = Date.now();
    extractProductPicture(html, `${PAGE}?${manyFields(400)}`, true);
    expect(Date.now() - from).toBeLessThan(1_000);
  });
});

describe('what a page read reports', () => {
  const read = (html: string, opts = {}) => extractFromHtml(html, PAGE, opts);

  it('the picture with the price', async () => {
    expect(await read(ld(product({ image: A })))).toMatchObject({ price: 45, picture: fromProduct(A) });
    expect(await read(ld(product()) + share)).toMatchObject({ picture: { fromProduct: false } });
    expect(await read(ld(product()))).not.toHaveProperty('picture');
    // A short link, once followed: by the page it led to.
    const short = await extractFromHtml(ld(product({ image: A })) + share, 'https://www.amazon.co.uk/dp/B0EXAMPLE1', { requestedUrl: 'https://amzn.eu/d/made-up' });
    expect(short).toMatchObject({ price: 45 });
    expect(short).not.toHaveProperty('picture');
  });

  it('sold out: only the product\'s own, and only if the page stayed where it was', async () => {
    const soldOut = (more = {}) => ld(product({ offers: { '@type': 'Offer', price: '45.00', availability: 'https://schema.org/OutOfStock' }, ...more })) + share;
    expect(await read(soldOut({ image: A }), { readOnUrl: PAGE })).toMatchObject({ outOfStock: true, picture: fromProduct(A) });
    expect(await read(soldOut())).not.toHaveProperty('picture');
    for (const readOnUrl of ['https://shop.example/sorry', null]) {
      const moved = await read(soldOut({ image: A, name: 'Made-up mug' }), { readOnUrl });
      expect(moved).not.toHaveProperty('picture');
      expect(moved.title).toBeNull(); // nor does it name an item
    }
    expect((await read(soldOut({ name: 'Made-up mug' }), { readOnUrl: PAGE })).title).toBe('Made-up mug');
  });

  it('Shopify: the variant\'s picture, else the product\'s', async () => {
    const answer = async (variant: object, more: object = {}) => tryShopifyProduct('https://shopify.example/products/lamp', {
      now: 1, sleep: async () => {},
      fetchFn: vi.fn(async () => new Response(JSON.stringify({
        id: 1, title: 'Lamp', variants: [{ id: 2, title: 'Red', price: 4500, available: true, ...variant }], ...more,
      }))) as never,
    });
    const image = { featured_image: '//cdn.shop.example/a.jpg' };
    expect(await answer({}, image)).toMatchObject({ price: 45, picture: fromProduct(A) });
    expect(await answer({ featured_image: { src: 'https://cdn.shop.example/red.jpg' } }, image)).toMatchObject({ picture: fromProduct('https://cdn.shop.example/red.jpg') });
    expect(await answer({ available: false, featured_image: null }, image)).toMatchObject({ outOfStock: true, picture: fromProduct(A) });
    expect(await answer({})).not.toHaveProperty('picture');
  });

  it('Shopify: not when the request was sent on to another product', async () => {
    const answer = async (landed: string, available = true) => tryShopifyProduct('https://shopify.example/products/Lamp', {
      now: 1, sleep: async () => {},
      fetchFn: vi.fn(async () => Object.defineProperty(new Response(JSON.stringify({
        id: 1, title: 'Lamp', featured_image: A, variants: [{ id: 2, title: 'Red', price: 4500, available }],
      })), 'url', { value: landed })) as never,
    });
    expect(await answer('https://shopify.example/products/mug.js')).not.toHaveProperty('picture');
    expect(await answer('https://shopify.example/products/mug.js', false)).not.toHaveProperty('picture');
    expect(await answer('https://www.shopify.example/en/products/lamp.js')).toMatchObject({ picture: fromProduct(A) });
  });
});
