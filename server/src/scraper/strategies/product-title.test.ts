import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanProductTitle, extractProductTitle, extractProductMarkupTitle } from './product-title.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string =>
  readFileSync(resolve(__dirname, '__fixtures__', name), 'utf8');

describe('extractProductTitle', () => {
  it('prefers JSON-LD Product.name over og:title and <title>', () => {
    const html = `
      <html><head>
        <title>SEO Junk Title | MegaStore</title>
        <meta property="og:title" content="OG Widget">
        <script type="application/ld+json">{"@type":"Product","name":"Widget Pro 3000","offers":{"@type":"Offer","price":"49.99"}}</script>
      </head><body></body></html>`;
    expect(extractProductTitle(html)).toBe('Widget Pro 3000');
  });

  it('finds Product.name inside @graph containers', () => {
    const html = `<script type="application/ld+json">{"@graph":[{"@type":"WebSite"},{"@type":"Product","name":"Nested Gadget"}]}</script>`;
    expect(extractProductTitle(html)).toBe('Nested Gadget');
  });

  describe('a Product in a list of other products is not the page product', () => {
    const ld = (json: string) => `<script type="application/ld+json">${json}</script>`;

    it('skips a recommendations ItemList; the markup-only read finds nothing, the share flow falls back', () => {
      const html = `<title>No longer available | Made-up Store</title>${ld(
        '{"@type":"ItemList","itemListElement":[{"@type":"ListItem","item":{"@type":"Product","name":"Recommended Other Rod"}}]}')}`;
      expect(extractProductMarkupTitle(html)).toBeNull();
      expect(extractProductTitle(html)).toBe('No longer available');
    });

    it.each(['itemListElement', 'isRelatedTo', 'isSimilarTo', 'isAccessoryOrSparePartFor', 'isConsumableFor', 'addOn'])(
      'skips %s',
      (key) => {
        const html = ld(`{"@type":"WebPage","${key}":[{"@type":"Product","name":"Made-up Other Product"}]}`);
        expect(extractProductMarkupTitle(html)).toBeNull();
      },
    );

    it("a top-level Offer's title is the product it offers, not an add-on listed before it", () => {
      const html = ld(`{"@type":"Offer","price":"20",
        "addOn":{"@type":"Offer","itemOffered":{"@type":"Product","name":"Made-up Warranty"}},
        "itemOffered":{"@type":"Product","name":"Made-up Main Item"}}`);
      expect(extractProductMarkupTitle(html)).toBe('Made-up Main Item');
    });

    it("still finds the page's own Product next to them, in @graph or mainEntity", () => {
      const graph = ld(`{"@graph":[
        {"@type":"ItemList","itemListElement":[{"@type":"Product","name":"Recommended Other Rod"}]},
        {"@type":"Product","name":"Made-up Carbon Rod","isRelatedTo":{"@type":"Product","name":"Made-up Reel"}}]}`);
      expect(extractProductMarkupTitle(graph)).toBe('Made-up Carbon Rod');
      const main = ld('{"@type":"WebPage","mainEntity":{"@type":"Product","name":"Made-up Landing Net"}}');
      expect(extractProductMarkupTitle(main)).toBe('Made-up Landing Net');
    });

    it('keeps walking after a skipped key: the own Product listed after it is still found', () => {
      const html = ld(`{"@type":"WebPage",
        "isRelatedTo":{"@type":"Product","name":"Made-up Reel"},
        "itemListElement":[{"@type":"Product","name":"Recommended Other Rod"}],
        "mainEntity":{"@type":"Product","name":"Made-up Carbon Rod"}}`);
      expect(extractProductMarkupTitle(html)).toBe('Made-up Carbon Rod');
    });

    it("a ProductGroup's variants aren't skipped: the page still gets a title (its first variant's, see the todo line)", () => {
      const html = ld(`{"@type":"ProductGroup","name":"Made-up Rod Family",
        "hasVariant":[{"@type":"Product","name":"Made-up Carbon Rod, 7 ft"},{"@type":"Product","name":"Made-up Carbon Rod, 8 ft"}]}`);
      expect(extractProductMarkupTitle(html)).toBe('Made-up Carbon Rod, 7 ft');
    });
  });

  it('falls back to og:title, both attribute orders', () => {
    expect(
      extractProductTitle(`<meta property="og:title" content="OG Widget">`),
    ).toBe('OG Widget');
    expect(
      extractProductTitle(`<meta content="OG Widget" property="og:title">`),
    ).toBe('OG Widget');
  });

  it('falls back to <title> with boilerplate stripped', () => {
    expect(
      extractProductTitle(`<title>Amazon.com: Widget Pro 3000 : Electronics | Amazon</title>`),
    ).toBe('Widget Pro 3000 : Electronics');
  });

  it('returns null on empty/linkless documents', () => {
    expect(extractProductTitle('<html><body>nothing here</body></html>')).toBeNull();
    expect(extractProductTitle('')).toBeNull();
  });

  it('tolerates invalid JSON-LD and keeps cascading', () => {
    const html = `
      <script type="application/ld+json">{not json</script>
      <meta property="og:title" content="Recovered Widget">`;
    expect(extractProductTitle(html)).toBe('Recovered Widget');
  });

  it('extracts a real name from the Newegg fixture', () => {
    const name = extractProductTitle(fixture('newegg-wd-red-10tb.html'));
    expect(name).toBeTruthy();
    expect(name!.length).toBeGreaterThan(10);
    expect(name!).toMatch(/wd|red|10tb|hard drive/i);
  });
});

describe('cleanProductTitle', () => {
  it('leaves a character number that does not exist as it is, instead of failing the read', () => {
    expect(cleanProductTitle('Kettle &#9999999999; &#1114112; &#55357; 1&#160;L &#128522;'))
      .toBe('Kettle &#9999999999; &#1114112; &#55357; 1 L 😊');
    expect(extractProductTitle(`<title>Made-up Kettle &#${'9'.repeat(400)};</title>`)).toMatch(/^Made-up Kettle/);
  });

  it('decodes entities and collapses whitespace', () => {
    expect(cleanProductTitle('Ben &amp; Jerry&#39;s   Widget')).toBe("Ben & Jerry's Widget");
  });

  it("reads Amazon's own title element when the page has no JSON-LD or og:title", () => {
    // Made-up page in the shape Amazon serves: category suffix in <title>,
    // the clean name only in #productTitle (with inner markup and padding).
    const html = `<html><head><title>Amazon.com: Example Widget 3000 : Electronics</title></head>
      <body><span id="productTitle" class="a-size-large">
        Example <b>Widget</b> 3000 &amp; Case
      </span></body></html>`;
    expect(extractProductTitle(html)).toBe('Example Widget 3000 & Case');
  });

  it('keeps hyphenated product names but drops store suffixes', () => {
    expect(cleanProductTitle('Widget Pro - Walmart.com')).toBe('Widget Pro');
    expect(cleanProductTitle('Cast Iron Skillet - 12 inch')).toBe('Cast Iron Skillet - 12 inch');
  });

  it('caps at 200 chars and nulls empty results', () => {
    expect(cleanProductTitle('x'.repeat(300))!.length).toBe(200);
    expect(cleanProductTitle('   ')).toBeNull();
  });
});
