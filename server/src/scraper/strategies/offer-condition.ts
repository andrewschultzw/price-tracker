import type { TrackerUrlCondition } from '../../db/queries.js';

/**
 * Which of a page's offers belongs to a store, by the store's condition
 * label. A page can sell one product new and refurbished; without this the
 * first offer listed, or the lowest, was read whatever its condition.
 *
 * What a page can state, and the labels that take it:
 *
 *   schema.org                    our label
 *   NewCondition, or none stated  new
 *   RefurbishedCondition          refurb
 *   UsedCondition                 warehouse, open_box (schema.org has no
 *                                 word for either; stores mark both as used)
 *   DamagedCondition              none: never taken for any label while a
 *                                 matching offer exists
 *
 * "Open box" in plain words is taken for open_box only. A value we don't
 * know counts as none stated.
 */
type StatedCondition = 'new' | 'refurbished' | 'used' | 'open_box' | 'damaged';

const TAKES: Record<TrackerUrlCondition, readonly StatedCondition[]> = {
  new: ['new'],
  refurb: ['refurbished'],
  warehouse: ['used'],
  open_box: ['open_box', 'used'],
};

const STATED: ReadonlyMap<string, StatedCondition> = new Map([
  ['new', 'new'],
  ['refurbished', 'refurbished'],
  ['used', 'used'],
  ['damaged', 'damaged'],
  ['openbox', 'open_box'],
]);

/** An offer's `itemCondition`: a schema.org URL or name, plain words, `{ "@id": ... }`, or a list of those. */
function statedCondition(value: unknown): StatedCondition | null {
  if (Array.isArray(value)) {
    for (const v of value) {
      const c = statedCondition(v);
      if (c) return c;
    }
    return null;
  }
  if (value && typeof value === 'object') return statedCondition((value as Record<string, unknown>)['@id']);
  if (typeof value !== 'string') return null;
  const word = value.trim().toLowerCase()
    .replace(/^(?:https?:\/\/(?:www\.)?schema\.org\/|schema:)/, '')
    .replace(/[\s_-]/g, '')
    .replace(/condition$/, '');
  return STATED.get(word) ?? null;
}

export type AvailabilitySignal = 'in_stock' | 'out_of_stock';

const IN_STOCK = new Set(['instock', 'limitedavailability', 'instoreonly', 'onlineonly']);
const OUT_OF_STOCK = new Set(['outofstock', 'soldout', 'discontinued']);

/** Normalize "https://schema.org/InStock", "http://...", or bare "InStock". */
export function classifyAvailability(value: unknown): AvailabilitySignal | null {
  if (typeof value !== 'string') return null;
  const tail = value.trim().toLowerCase().replace(/^https?:\/\/schema\.org\//, '');
  if (IN_STOCK.has(tail)) return 'in_stock';
  if (OUT_OF_STOCK.has(tail)) return 'out_of_stock';
  return null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** An Offer's or AggregateOffer's own price, or null. */
export function offerPrice(offer: Obj): number | null {
  const parsed = parseFloat(String(offer.price ?? offer.lowPrice));
  return !isNaN(parsed) && parsed > 0 ? parsed : null;
}

/** What the page is read for: its price, or whether the product can be bought. */
export type OfferQuestion = 'price' | 'stock';

const ANSWERS: Record<OfferQuestion, (offer: Obj) => boolean> = {
  price: o => offerPrice(o) !== null,
  stock: o => classifyAvailability(o.availability) !== null,
};

const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : isObj(v) ? [v] : []);

/**
 * One product's `offers`, less those of another condition than the label
 * takes. Returned as it came when every offer matches, or when no matching
 * one answers the question: the product is then read as listed.
 *
 * `inherited` is what the product (or the AggregateOffer around them) states
 * for offers that state nothing themselves. Looks inside a price range, and
 * no deeper (`insideRange`).
 */
function matchingOffers(
  offers: unknown,
  label: TrackerUrlCondition,
  inherited: StatedCondition | null,
  question: OfferQuestion,
  insideRange = false,
): unknown {
  const matches = (o: Obj, around: StatedCondition | null) =>
    TAKES[label].includes(statedCondition(o.itemCondition) ?? around ?? 'new');
  const answers = ANSWERS[question];
  const kept: unknown[] = [];
  let changed = false;
  for (const el of Array.isArray(offers) ? offers : [offers]) {
    if (!isObj(el)) continue;
    const inside = insideRange ? [] : listOf(el.offers);
    if (inside.length > 0) {
      // A price range over several offers: its lowPrice is the lowest of any
      // condition. With another condition among them, the matching offers
      // stand in for it, lowest first.
      const condition = statedCondition(el.itemCondition) ?? inherited;
      const inner = matchingOffers(inside, label, condition, question, true);
      if (inner !== inside) {
        const price = (o: unknown) => (isObj(o) ? offerPrice(o) : null) ?? Number.MAX_VALUE;
        kept.push(...[...(inner as unknown[])].sort((x, y) => price(x) - price(y)));
        changed = true;
      } else if (inside.every(o => !isObj(o) || matches(o, condition))) {
        kept.push(...(answers(el) ? [el] : inside));
      } else {
        changed = true; // another condition's, or no matching offer answers
      }
      continue;
    }
    if (matches(el, inherited)) kept.push(el);
    else changed = true;
  }
  if (!changed) return offers;
  const usable = kept.filter((o): o is Obj => isObj(o) && answers(o));
  return usable.length > 0 ? usable.map(readable) : offers;
}

/** The price walk (jsonld.ts) reads only these two types, written so; an offer picked here is one whatever the page calls it. */
const readable = (offer: Obj): Obj =>
  offer['@type'] === 'Offer' || offer['@type'] === 'AggregateOffer' ? offer : { ...offer, '@type': 'Offer' };

/**
 * A copy of a page's JSON-LD in which every product keeps only the offers
 * that match the store's label (matchingOffers). Only offers of the same
 * product are weighed against each other, so this never turns to another
 * product on the page.
 */
export function withMatchingOffers(
  data: unknown,
  label: TrackerUrlCondition,
  question: OfferQuestion,
  inherited: StatedCondition | null = null,
): unknown {
  if (Array.isArray(data)) return data.map(d => withMatchingOffers(d, label, question, inherited));
  if (!isObj(data)) return data;
  const condition = statedCondition(data.itemCondition) ?? inherited;
  const out: Obj = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === '__proto__') continue; // assigning it would set the copy's prototype
    out[key] = key === 'offers'
      ? withMatchingOffers(matchingOffers(value, label, condition, question), label, question, condition)
      : withMatchingOffers(value, label, question);
  }
  return out;
}

/**
 * The condition a shop's variant name states ("Refurbished", "Black / Open
 * Box", "Used - Good"), or 'new'. Only when it is a whole option, or starts
 * one before a dash, colon, comma or bracket: "Used Blue" is a colour.
 */
export function variantCondition(title: string): StatedCondition {
  for (const option of title.split('/')) {
    const m = option.trim().toLowerCase().match(
      /^(?:(?:certified|factory|manufacturer|seller)[ -])?(refurbished|refurb|open[ -]?box|used|pre-?owned|damaged)(?: condition)?\s*(?:$|[-–—:,(])/,
    );
    if (!m) continue;
    if (m[1].startsWith('refurb')) return 'refurbished';
    if (m[1].startsWith('open')) return 'open_box';
    if (m[1] === 'damaged') return 'damaged';
    return 'used';
  }
  return 'new';
}

/** The variants a store's label takes, or all of them when none matches. */
export function matchingVariants<V extends { title: string | null }>(variants: V[], label: TrackerUrlCondition): V[] {
  const matching = variants.filter(v => TAKES[label].includes(variantCondition(v.title ?? '')));
  return matching.length > 0 ? matching : variants;
}
