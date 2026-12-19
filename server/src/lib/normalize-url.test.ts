import { describe, it, expect } from 'vitest';
import { normalizeTrackerUrl, legacyTrackerKey, normalizeAmazonUrl, canonicalSellerUrl, publicProductKey, publicProductUrl, stripPersonalIds, isShortLinkUrl } from './normalize-url.js';

describe('normalizeTrackerUrl', () => {
  it('returns null on malformed input', () => {
    expect(normalizeTrackerUrl('')).toBeNull();
    expect(normalizeTrackerUrl('not a url')).toBeNull();
    expect(normalizeTrackerUrl('http://')).toBeNull();
  });

  it('canonicalizes the hostname via the alias table', () => {
    expect(normalizeTrackerUrl('https://smile.amazon.com/dp/B0XYZ'))
      .toBe('amazon.com/dp/b0xyz');
    expect(normalizeTrackerUrl('https://music.amazon.com/dp/B0XYZ'))
      .toBe('amazon.com/dp/b0xyz');
  });

  it('lowercases the pathname', () => {
    expect(normalizeTrackerUrl('https://amazon.com/DP/B0XYZ'))
      .toBe('amazon.com/dp/b0xyz');
  });

  it('strips tracking query params', () => {
    expect(normalizeTrackerUrl('https://amazon.com/dp/B0XYZ?tag=abc&utm_source=x'))
      .toBe('amazon.com/dp/b0xyz');
    expect(normalizeTrackerUrl('https://amazon.com/dp/B0XYZ?ref=nav&_encoding=UTF8&psc=1'))
      .toBe('amazon.com/dp/b0xyz');
  });

  // Made-up ids: this repo is public.
  it.each([
    'gclid', 'gclsrc', 'gbraid', 'wbraid', 'dclid', 'gad_source', 'fbclid', 'mibextid', 'msclkid', 'ttclid',
    'twclid', 'li_fat_id', 'yclid', 'igshid', 'epik', 'rdt_cid', 'ScCid', 'ef_id', 's_kwcid', 'tblci',
    'dicbo', '_branch_match_id',
    'irclickid', 'irgwc', 'cjevent', 'cjdata', 'awc', 'ranMID', 'ranEAID', 'ranSiteID', 'sscid',
    'clickref', 'avad', 'xcust', 'wmlspartner', 'rfsn',
    'mc_eid', 'mc_cid', '_kx', '_hsenc', '_hsmi', 'mkt_tok', 'oly_enc_id', 'oly_anon_id', 'vero_id',
    'ml_subscriber', 'ml_subscriber_hash', 'ck_subscriber_id', '_bta_tid', '_bta_c', 'omnisendContactID',
  ])('strips the click, affiliate or subscriber id %s and keeps the product params', param => {
    expect(normalizeTrackerUrl(`https://shop.example/item/77?color=red&${param}=FAKE-ID-123&size=m`))
      .toBe('shop.example/item/77?color=red&size=m');
  });

  it.each(['campid', 'mkcid', 'mkrid', 'mkevt', 'toolid', 'customid'])(
    'strips the eBay Partner Network id %s on eBay hosts only', param => {
      for (const host of ['www.ebay.com', 'ebay.co.uk', 'rover.ebay.com', 'www.ebay.de', 'www.ebay.com.', 'www.ebay.com..', 'ebay.us', 'ebay.co.jp', 'WWW.EBAY.COM']) {
        expect(normalizeTrackerUrl(`https://${host}/itm/123456789012?${param}=FAKE-ID-123&var=55`)).not.toContain(param);
      }
      // Elsewhere the name could be the store's own (a tool or a custom design).
      expect(normalizeTrackerUrl(`https://shop.example/item/77?${param}=FAKE-ID-123`)).toContain(`${param}=FAKE-ID-123`);
      for (const host of ['notebay.com', 'ebay.com.evil.example', 'myebay.co.uk']) {
        expect(normalizeTrackerUrl(`https://${host}/item/77?${param}=1`)).toContain(`${param}=1`);
      }
    },
  );

  it('strips an eBay Partner Network link down to the listing (made-up ids)', () => {
    expect(normalizeTrackerUrl(
      'https://www.ebay.com/itm/123456789012?mkcid=1&mkrid=711-53200-19255-0&siteid=0&campid=5330000000&customid=me&toolid=10001&mkevt=1',
    )).toBe('ebay.com/itm/123456789012?siteid=0');
  });

  it('keeps generic names a store may use for the product (id, sid, clickid, campaign) and is case-sensitive', () => {
    expect(normalizeTrackerUrl('https://shop.example/p?id=5&sid=9&clickid=3&campaign=spring'))
      .toBe('shop.example/p?campaign=spring&clickid=3&id=5&sid=9');
    expect(normalizeTrackerUrl('https://shop.example/p?id=5&CAMPID=7')).toBe('shop.example/p?CAMPID=7&id=5');
  });

  it('keeps product-identifying params and sorts them deterministically', () => {
    const a = normalizeTrackerUrl('https://newegg.com/p/N82E123?Item=N82E123&utm_source=x&foo=1');
    const b = normalizeTrackerUrl('https://newegg.com/p/N82E123?foo=1&Item=N82E123');
    expect(a).toBe(b);
    expect(a).toContain('Item=N82E123');
    expect(a).toContain('foo=1');
    expect(a).not.toContain('utm_source');
  });

  it('strips trailing slashes and fragments', () => {
    expect(normalizeTrackerUrl('https://amazon.com/dp/B0XYZ/#section'))
      .toBe('amazon.com/dp/b0xyz');
    expect(normalizeTrackerUrl('https://amazon.com/dp/B0XYZ/'))
      .toBe('amazon.com/dp/b0xyz');
  });

  it('produces the same key for amazon.com and smile.amazon.com with matching paths', () => {
    const a = normalizeTrackerUrl('https://smile.amazon.com/dp/B0XYZ');
    const b = normalizeTrackerUrl('https://www.amazon.com/dp/B0XYZ');
    expect(a).toBe(b);
  });

  it('does NOT collide distinct products', () => {
    expect(normalizeTrackerUrl('https://amazon.com/dp/B0XYZ'))
      .not.toBe(normalizeTrackerUrl('https://amazon.com/dp/B0ABC'));
  });

  it('canonicalizes short-link hostnames but keeps the opaque path', () => {
    const out = normalizeTrackerUrl('https://a.co/d/xyz');
    expect(out).toBe('amazon.com/d/xyz');
  });
});

describe('isShortLinkUrl', () => {
  it('is true for store short links only', () => {
    expect(isShortLinkUrl('https://a.co/d/MadeUp1')).toBe(true);
    expect(isShortLinkUrl('https://www.amzn.to/MadeUp2')).toBe(true);
    expect(isShortLinkUrl('https://AMZN.TO/MadeUp3')).toBe(true);
    expect(isShortLinkUrl('https://amzn.eu/d/MadeUp4')).toBe(true);
    expect(isShortLinkUrl('https://www.amzn.eu/d/MadeUp4')).toBe(true);
    // amzn.eu keeps its own host in the key: not a.co's amazon.com/d/x.
    expect(normalizeTrackerUrl('https://amzn.eu/d/MadeUp4')).toBe('amzn.eu/d/madeup4');
    expect(normalizeTrackerUrl('https://amzn.eu/d/MadeUp4')).not.toBe(normalizeTrackerUrl('https://a.co/d/MadeUp4'));
    // Its key can't tell: a.co/d/x keys like an amazon.com/d/x page would.
    expect(normalizeTrackerUrl('https://a.co/d/MadeUp1')).toBe(normalizeTrackerUrl('https://www.amazon.com/d/MadeUp1'));
    expect(isShortLinkUrl('https://www.amazon.com/d/MadeUp1')).toBe(false);
    expect(isShortLinkUrl('https://shop.example/s/made-up')).toBe(false);
    expect(isShortLinkUrl('not a url')).toBe(false);
  });
});

// Made-up ASINs and ids throughout: this repo is public.
const ASIN = 'B0FAKE1234';
const CANON = `https://www.amazon.com/dp/${ASIN}`;
const KEY = `amazon.com/dp/${ASIN.toLowerCase()}`;

describe('normalizeAmazonUrl', () => {
  it.each([
    ['plain /dp/', `https://www.amazon.com/dp/${ASIN}`],
    ['bare host', `https://amazon.com/dp/${ASIN}`],
    ['/gp/product/', `https://www.amazon.com/gp/product/${ASIN}`],
    ['/gp/aw/d/ (mobile)', `https://www.amazon.com/gp/aw/d/${ASIN}`],
    ['/exec/obidos/ASIN/', `https://www.amazon.com/exec/obidos/ASIN/${ASIN}`],
    ['slugged /Title/dp/ASIN/', `https://www.amazon.com/Fake-Widget-3000-Blue/dp/${ASIN}/`],
    ['slug with /ref= tail', `https://www.amazon.com/Fake-Widget/dp/${ASIN}/ref=sr_1_3`],
    ['smile.', `https://smile.amazon.com/dp/${ASIN}`],
    ['m.', `https://m.amazon.com/dp/${ASIN}`],
    ['amzn.com', `https://amzn.com/dp/${ASIN}`],
    ['lowercase asin', `https://www.amazon.com/dp/${ASIN.toLowerCase()}`],
  ])('reduces %s to /dp/<ASIN>', (_name, url) => {
    expect(normalizeAmazonUrl(url)).toBe(CANON);
  });

  it('strips every share and tracking parameter', () => {
    const shared =
      `https://www.amazon.com/Fake-Widget/dp/${ASIN}/ref=cm_sw_r_cp_ud_dp_FAKE?` +
      'social_share=cm_sw_r_cp_ud_dp_FAKE&linkCode=ll1&linkId=0123456789abcdef0123456789abcdef' +
      '&tag=fakeassociate-20&crid=FAKECRID&dib=eyJ2IjoiMSJ9.FAKE&dib_tag=se&colid=FAKELISTID123' +
      '&coliid=IFAKEITEM456&th=1&psc=1&pd_rd_w=abc&pd_rd_r=def&pf_rd_p=ghi&qid=1700000000' +
      '&sr=8-3&keywords=fake+widget&content-id=amzn1.sym.fake&ref_=ast_sto_dp';
    expect(normalizeAmazonUrl(shared)).toBe(CANON);
    expect(normalizeTrackerUrl(shared)).toBe(KEY);
  });

  it('keeps a regional store on its own host', () => {
    expect(normalizeAmazonUrl(`https://www.amazon.co.uk/Fake/dp/${ASIN}?th=1`))
      .toBe(`https://www.amazon.co.uk/dp/${ASIN}`);
    expect(normalizeAmazonUrl(`https://amazon.de/gp/product/${ASIN}`))
      .toBe(`https://www.amazon.de/dp/${ASIN}`);
  });

  it('leaves short links, ASIN-less Amazon pages and other retailers alone', () => {
    expect(normalizeAmazonUrl('https://amzn.to/3FakeLnk')).toBeNull();
    expect(normalizeAmazonUrl('https://a.co/d/fAkEcOdE')).toBeNull();
    expect(normalizeAmazonUrl('https://www.amazon.com/s?k=fake+widget')).toBeNull();
    expect(normalizeAmazonUrl(`https://www.example.com/dp/${ASIN}`)).toBeNull();
    expect(normalizeAmazonUrl('not a url')).toBeNull();
  });

  it('canonicalSellerUrl rewrites Amazon product links only', () => {
    expect(canonicalSellerUrl(`https://www.amazon.com/Fake/dp/${ASIN}?tag=x-20`)).toBe(CANON);
    expect(canonicalSellerUrl('https://a.co/d/fAkEcOdE')).toBe('https://a.co/d/fAkEcOdE');
    expect(canonicalSellerUrl('https://www.newegg.com/p/N82E1?Item=N82E1')).toBe('https://www.newegg.com/p/N82E1?Item=N82E1');
  });
});

describe('normalizeTrackerUrl keys Amazon on the ASIN', () => {
  it('gives every link form of one product the same key', () => {
    const forms = [
      `https://www.amazon.com/dp/${ASIN}`,
      `https://www.amazon.com/gp/product/${ASIN}?psc=1`,
      `https://www.amazon.com/Fake-Widget-3000/dp/${ASIN}/ref=sr_1_1?qid=1&sr=8-1`,
      `https://smile.amazon.com/gp/aw/d/${ASIN}`,
      `https://amzn.com/dp/${ASIN}`,
    ];
    for (const f of forms) expect(normalizeTrackerUrl(f)).toBe(KEY);
  });

  it.each([
    'amazon.co.uk', 'amazon.de', 'amazon.fr', 'amazon.it', 'amazon.es', 'amazon.ca', 'amazon.co.jp',
    'amazon.com.mx', 'amazon.com.au',
    // Outside the alias table: these always kept their domain, now keyed on the ASIN too.
    'amazon.in', 'amazon.nl', 'amazon.se', 'amazon.pl', 'amazon.com.br',
  ])("keys %s apart from amazon.com, on the ASIN", (store) => {
    const key = `${store}/dp/${ASIN.toLowerCase()}`;
    expect(normalizeTrackerUrl(`https://www.${store}/dp/${ASIN}`)).toBe(key);
    expect(normalizeTrackerUrl(`https://${store}/Fake-Widget/dp/${ASIN}/ref=sr_1_1?qid=1&th=1`)).toBe(key);
    expect(normalizeTrackerUrl(`https://smile.${store}/gp/product/${ASIN}`)).toBe(key);
    expect(publicProductUrl(null, key)).toBe(`https://www.${store}/dp/${ASIN}`);
  });

  it.each([
    ['https://www.ebay.co.uk/itm/100000000001?mkcid=1', 'ebay.co.uk/itm/100000000001'],
    ['https://www.ebay.de/itm/100000000001', 'ebay.de/itm/100000000001'],
    ['https://www.ebay.ca/itm/100000000001', 'ebay.ca/itm/100000000001'],
    ['https://www.newegg.ca/p/N82E00000001', 'newegg.ca/p/n82e00000001'],
    ['https://www.bestbuy.ca/en-ca/product/made-up/00000001', 'bestbuy.ca/en-ca/product/made-up/00000001'],
    ['https://www.walmart.ca/en/ip/made-up/0000001', 'walmart.ca/en/ip/made-up/0000001'],
    ['https://www.costco.ca/made-up.product.100000001.html', 'costco.ca/made-up.product.100000001.html'],
    ['https://www.homedepot.ca/product/made-up/1000000001', 'homedepot.ca/product/made-up/1000000001'],
    ['https://www.lowes.ca/product/made-up/1000000001', 'lowes.ca/product/made-up/1000000001'],
    ['https://m.ebay.co.uk/itm/100000000001', 'ebay.co.uk/itm/100000000001'],
  ])('keys the regional store %s under its own domain', (url, key) => {
    expect(normalizeTrackerUrl(url)).toBe(key);
  });

  it.each([
    ['https://amzn.to/3FakeLnk', 'amazon.com/3fakelnk'],
    ['https://a.co/d/fAkEcOdE', 'amazon.com/d/fakecode'],
    ['https://ebay.to/3FakeLnk', 'ebay.com/3fakelnk'],
    ['https://www.newegg.io/FakeLnk', 'newegg.com/fakelnk'],
    ['https://www.aliexpress.us/item/1000000001.html', 'aliexpress.com/item/1000000001.html'],
    ['https://www.bh.com/c/product/1000001-REG', 'bhphotovideo.com/c/product/1000001-reg'],
    ['https://etsy.me/3FakeLnk', 'etsy.com/3fakelnk'],
    ['https://www.ebay.com/itm/100000000001', 'ebay.com/itm/100000000001'],
    ['https://www.bestbuy.com/site/made-up/0000001.p', 'bestbuy.com/site/made-up/0000001.p'],
  ])('still keys %s under its brand', (url, key) => {
    expect(normalizeTrackerUrl(url)).toBe(key);
  });

  it("doesn't take a lookalike host for a regional store", () => {
    expect(normalizeTrackerUrl('https://amazon.co.uk.example/dp/B0FAKE1234')).toBe('amazon.co.uk.example/dp/b0fake1234');
    expect(normalizeTrackerUrl('https://notamazon.co.uk/dp/B0FAKE1234')).toBe('notamazon.co.uk/dp/b0fake1234');
    expect(publicProductUrl(null, 'amazon.evil.example/dp/b0fake1234')).toBeNull();
  });

  it('the legacy key (for the re-key pass) is the pre-split rule', () => {
    expect(legacyTrackerKey(`https://www.amazon.co.uk/Fake/dp/${ASIN}`)).toBe(KEY);
    expect(legacyTrackerKey(`https://www.amazon.in/Fake-Widget/dp/${ASIN}`)).toBe(`amazon.in/fake-widget/dp/${ASIN.toLowerCase()}`);
    expect(legacyTrackerKey('https://www.ebay.de/itm/100000000001')).toBe('ebay.com/itm/100000000001');
    expect(legacyTrackerKey(`https://www.amazon.com/dp/${ASIN}`)).toBe(KEY);
    expect(legacyTrackerKey('https://www.shop.example/p/1')).toBe(normalizeTrackerUrl('https://www.shop.example/p/1'));
  });

  it('strips list ids and affiliate link ids from ASIN-less Amazon links too', () => {
    expect(normalizeTrackerUrl('https://www.amazon.com/hz/wishlist/ls?colid=FAKELIST&coliid=IFAKE&linkId=abc&tag=x-20'))
      .toBe('amazon.com/hz/wishlist/ls');
  });

  it('does not strip Amazon-only search params from other retailers', () => {
    expect(normalizeTrackerUrl('https://shop.example.com/item?th=2&sr=big')).toBe('shop.example.com/item?sr=big&th=2');
  });

  it('does not strip Amazon share params from other retailers (colid can be a colour id there)', () => {
    expect(normalizeTrackerUrl('https://shop.example.com/p?Ref=abc&id=5&colid=red&creative=x&linkId=1'))
      .toBe('shop.example.com/p?colid=red&creative=x&id=5&linkId=1&Ref=abc');
    // The global list is still exact-case, as before this change.
    expect(normalizeTrackerUrl('https://shop.example.com/p?TAG=x&tag=y')).toBe('shop.example.com/p?TAG=x');
  });

  it('strips Amazon params on regional stores outside the alias table', () => {
    expect(normalizeTrackerUrl(`https://www.amazon.in/hz/wishlist/ls?colid=FAKELIST&linkId=abc&qid=5`))
      .toBe('amazon.in/hz/wishlist/ls');
    expect(normalizeTrackerUrl(`https://www.amazon.in/dp/${ASIN}?th=1&qid=5`)).toBe(`amazon.in/dp/${ASIN.toLowerCase()}`);
  });
});

describe('publicProductKey', () => {
  it('re-keys a pre-v24 key that still carries share parameters', () => {
    expect(publicProductKey(`amazon.com/fake-widget/dp/${ASIN.toLowerCase()}?colid=FAKELIST&coliid=IFAKE`)).toBe(KEY);
    expect(publicProductKey('amazon.com/hz/wishlist/ls?colid=FAKELIST&linkid=abc')).toBe('amazon.com/hz/wishlist/ls');
  });

  it('leaves a non-Amazon key unchanged (v24 must not re-key other stores)', () => {
    for (const key of ['shop.example.com/item?color=red&linkid=abc', 'shop.example.com/p?colid=red&creative=x&id=5&Ref=abc']) {
      expect(publicProductKey(key)).toBe(key);
    }
  });

  it('cleans an older key that still carries a click, affiliate or subscriber id', () => {
    expect(publicProductKey('ebay.com/itm/123456789012?campid=5330000000&mkcid=1&siteid=0')).toBe('ebay.com/itm/123456789012?siteid=0');
    expect(publicProductKey('shop.example/item/77?color=red&mc_eid=FAKE123&fbclid=FAKE456')).toBe('shop.example/item/77?color=red');
  });

  it('is idempotent on a clean key', () => {
    expect(publicProductKey(KEY)).toBe(KEY);
    expect(publicProductKey('newegg.com/p/n82e1?Item=N82E1')).toBe('newegg.com/p/n82e1?Item=N82E1');
  });
});

// All URLs are made up.
describe('publicProductUrl', () => {
  it('gives Amazon its canonical product link, with no share or affiliate parameters', () => {
    expect(publicProductUrl(
      'https://www.amazon.com/Some-Thing/dp/B0SAMPLE01/ref=sr_1_1?colid=LIST1&linkId=abc&tag=someone-20',
      'amazon.com/dp/b0sample01',
    )).toBe('https://www.amazon.com/dp/B0SAMPLE01');
  });

  it('keeps the path as written elsewhere (paths can be case-sensitive), minus tracking and the fragment', () => {
    expect(publicProductUrl(
      'https://www.shop.example/Products/Widget-ABC?utm_source=x&color=Red&ref=home#reviews',
      normalizeTrackerUrl('https://www.shop.example/Products/Widget-ABC?color=Red')!,
    )).toBe('https://www.shop.example/Products/Widget-ABC?color=Red');
  });

  it("never publishes a tracker URL that doesn't normalize to the page's key (wrappers, redirects)", () => {
    // An email click link the scheduler re-keyed to the store page after a redirect.
    expect(publicProductUrl('https://click.mail.example/?qs=TOKEN123', 'shop.example/item/77')).toBeNull();
    // A different path on the same store, too.
    expect(publicProductUrl('https://shop.example/old', 'shop.example/new')).toBeNull();
    // Case and www. may differ from the key; that is the point of the link.
    expect(publicProductUrl('https://www.shop.example/Item/77', 'shop.example/item/77')).toBe('https://www.shop.example/Item/77');
  });

  it.each(['www.ebay.com.', 'www.ebay.com..', 'www.ebay.com...'])('never publishes eBay ids through the trailing-dot host %s', host => {
    const typed = `https://${host}/itm/123456789012?campid=5330000000&customid=me&siteid=0`;
    const key = normalizeTrackerUrl(typed)!;
    expect(key).not.toMatch(/campid|customid/);
    expect(publicProductUrl(typed, key) ?? '').not.toMatch(/campid|customid|5330000000/);
  });

  it('publishes a store link without the owner\'s affiliate or subscriber ids, even under an older key', () => {
    const typed = 'https://www.ebay.com/itm/123456789012?mkcid=1&siteid=0&campid=5330000000&customid=me&mkevt=1';
    // A key stored before these ids were stripped, and the key as it is now.
    for (const key of ['ebay.com/itm/123456789012?campid=5330000000&customid=me&mkcid=1&mkevt=1&siteid=0', 'ebay.com/itm/123456789012?siteid=0']) {
      expect(publicProductUrl(typed, key)).toBe('https://www.ebay.com/itm/123456789012?siteid=0');
    }
    expect(publicProductUrl('https://shop.example/Item/77?mc_eid=FAKE123&_kx=FAKE456', 'shop.example/item/77')).toBe('https://shop.example/Item/77');
  });

  it('without a tracker URL: Amazon from its key, anything else no link', () => {
    expect(publicProductUrl(null, 'amazon.com/dp/b0sample01')).toBe('https://www.amazon.com/dp/B0SAMPLE01');
    expect(publicProductUrl(null, 'shop.example/products/widget-abc')).toBeNull();
  });

  it("never publishes an Amazon short link or list: only a /dp/ product link, else from the key, else nothing", () => {
    // A short link (often an owner's affiliate link) falls back to the key's product link.
    expect(publicProductUrl('https://amzn.to/3AbCdEf', 'amazon.com/dp/b0sample01')).toBe('https://www.amazon.com/dp/B0SAMPLE01');
    expect(publicProductUrl('https://a.co/d/AbCdEf1', 'amazon.com/dp/b0sample01')).toBe('https://www.amazon.com/dp/B0SAMPLE01');
    // A private list: its id must not become a working link.
    expect(publicProductUrl('https://www.amazon.com/hz/wishlist/ls/3ABCDEF1GHIJ?ref_=wl_share', 'amazon.com/hz/wishlist/ls/3abcdef1ghij')).toBeNull();
    expect(publicProductUrl('https://amzn.to/3AbCdEf', 'amazon.com/3abcdef')).toBeNull();
  });

  it('never returns a non-http(s) URL', () => {
    expect(publicProductUrl('javascript:alert(1)', 'shop.example/x')).toBeNull();
    expect(publicProductUrl('not a url', 'shop.example/x')).toBeNull();
  });
});

// All URLs and ids are made up.
describe('stripPersonalIds (shared wishlist links)', () => {
  it.each(['gclid', 'fbclid', 'msclkid', 'ttclid', 'mc_eid', 'mc_cid', '_kx', '_hsenc', '_hsmi', 'mkt_tok', 'ck_subscriber_id',
    '_gl', 'srsltid', '_ga', '_gid', '_gat'])(
    'drops the ad-click or subscriber id %s', param => {
      expect(stripPersonalIds(`https://shop.example/item/77?color=red&${param}=FAKE123&size=m`))
        .toBe('https://shop.example/item/77?color=red&size=m');
    },
  );

  it("keeps the owner's affiliate ids, and campaign tags, on purpose", () => {
    const link = 'https://www.ebay.com/itm/123456789012?mkcid=1&campid=5330000000&customid=me&toolid=10001&mkevt=1';
    expect(stripPersonalIds(link)).toBe(link);
    const mixed = 'https://shop.example/p/9?irclickid=FAKEAFF&gclid=FAKECLICK&awc=1_2&mc_eid=FAKESUB&utm_source=mail&tag=me-20';
    expect(stripPersonalIds(mixed)).toBe('https://shop.example/p/9?irclickid=FAKEAFF&awc=1_2&utm_source=mail&tag=me-20');
  });

  it('leaves the rest of the link byte for byte: encoding, order, repeats and the fragment', () => {
    expect(stripPersonalIds('https://shop.example/s?q=red%20shoes&a=1+2&fbclid=X&b=%E2%9C%93&a=3#reviews'))
      .toBe('https://shop.example/s?q=red%20shoes&a=1+2&b=%E2%9C%93&a=3#reviews');
    expect(stripPersonalIds('https://shop.example/item?gclid=X#top')).toBe('https://shop.example/item#top');
    expect(stripPersonalIds('https://shop.example/item?gclid=X&_kx=Y')).toBe('https://shop.example/item');
  });

  it('matches an encoded key, and ignores a key that only looks similar', () => {
    expect(stripPersonalIds('https://shop.example/i?%67clid=X&id=1')).toBe('https://shop.example/i?id=1');
    expect(stripPersonalIds('https://shop.example/i?GCLID=X&gclid_x=1&xgclid=2')).toBe('https://shop.example/i?GCLID=X&gclid_x=1&xgclid=2');
  });

  it('returns anything else unchanged', () => {
    for (const u of ['https://shop.example/item/77', 'https://shop.example/i?id=%E0%A4%A&x=1', 'not a url', 'javascript:alert(1)?gclid=1', 'ftp://shop.example/f?gclid=1']) {
      expect(stripPersonalIds(u)).toBe(u);
    }
  });

  it('keeps a piece whose key is a malformed escape, and still drops the ids next to it', () => {
    expect(stripPersonalIds('https://shop.example/i?%E0=1&gclid=2')).toBe('https://shop.example/i?%E0=1');
  });

  it('drops ids hidden by tabs or newlines, which the browser deletes when it opens the link', () => {
    for (const u of ['https://shop.example/i?g\tclid=X&id=1', 'https://shop.example/i?gcl\nid=X&id=1', 'https://shop.example/i?mc_\r\neid=X&id=1']) {
      const out = stripPersonalIds(u);
      expect(out).toBe('https://shop.example/i?id=1');
      expect(new URL(out).searchParams.has('gclid') || new URL(out).searchParams.has('mc_eid')).toBe(false);
    }
  });

  it('keeps a bare trailing #, and the rest of the address (credentials, IPv6 host, port)', () => {
    expect(stripPersonalIds('https://shop.example/i?x=1&gclid=2#')).toBe('https://shop.example/i?x=1#');
    expect(stripPersonalIds('https://shop.example/i?gclid=2#')).toBe('https://shop.example/i#');
    expect(stripPersonalIds('https://u:p@[2001:db8::1]:8443/a/b?gclid=1&x=2#f')).toBe('https://u:p@[2001:db8::1]:8443/a/b?x=2#f');
    expect(stripPersonalIds('http://shop.example:8080/?mc_eid=1')).toBe('http://shop.example:8080/');
  });

  it("leaves a '?' inside the fragment alone", () => {
    expect(stripPersonalIds('https://shop.example/i?gclid=1#tab?gclid=2')).toBe('https://shop.example/i#tab?gclid=2');
    expect(stripPersonalIds('https://shop.example/i#tab?gclid=2')).toBe('https://shop.example/i#tab?gclid=2');
  });
});
