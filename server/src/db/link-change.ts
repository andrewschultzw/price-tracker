/**
 * Changing a store's link: whether a new link can take the old one's place,
 * what the owner is told before they confirm, and the change itself.
 *
 * The owner has said it is the same product, so the item keeps its history
 * (table replaced_links; going back to an earlier link undoes that), and
 * nothing is sent for the price the new link starts with: the new store
 * gets a quiet mark of 0 (tracker_urls.quiet_price), which its first reading
 * replaces with its own price (scheduler/cron.ts, firstSinceRelabel).
 *
 * A store the patient browser reads can't be checked on the spot. Its new
 * link is added next to the old one, which stays until its owner removes it.
 * Going back to one it had before needs no look first: that one takes its
 * place again, and waits for its next check there.
 */
import { currencyFor } from '../lib/currency.js';
import { isShortLinkUrl, normalizeTrackerUrl } from '../lib/normalize-url.js';
import { logger } from '../logger.js';
import type { ScrapeOutcome } from '../scraper/extractor.js';
import { changeWhatCounts } from './condition-changes.js';
import { getDb } from './connection.js';
import { cancelArmedIntentsForStore } from './purchase-intents.js';
import {
  addTrackerUrl, getTrackerById, getTrackerUrlById, getTrackerUrlsForTracker, linkPast,
  refreshTrackerAggregates, rejoinPast, replaceTrackerUrl, updateTrackerUrl,
  type LinkPast, type Tracker, type TrackerUrl, type TrackerUrlCondition,
} from './queries.js';

/** What the server read on the new page. */
export interface LinkReading {
  name: string | null;
  /** Null: the page says it is out of stock. */
  price: number | null;
  currency: string;
  /** Where the page was, after any redirects. */
  url: string;
}

/** What the owner is shown before they confirm. */
export interface LinkCheck {
  /** Null: the patient browser reads this store, so nothing was read yet. */
  reading: LinkReading | null;
  /** The item had this page before, and its prices from then come back to it. */
  was_here: boolean;
  /** This store had this page before its link was changed: that is undone, and what was read since stops counting. */
  goes_back: boolean;
  /** The price is already within the target, and no alert goes out for it. */
  at_target: boolean;
  /** Prices with this label count for the item (db/counting.ts). */
  counts: boolean;
  /** The change switches "count every condition" on: no store would be left that counts. */
  turns_on: boolean;
}

export interface LinkRefusal {
  code: 'changed' | 'same_page' | 'already_here' | 'other_currency';
  error: string;
}

const REFUSALS: Record<LinkRefusal['code'], string> = {
  changed: 'This store was removed or its link was changed in the meantime, so nothing was changed now. Reload the page to see how it is.',
  same_page: 'This link opens the page this store already has, so there is nothing to change.',
  already_here: "This page is already one of this item's stores. If you don't need the old link any more, remove that store.",
  other_currency: "The new link's prices are in another currency than the old one's, so it can't carry on their history.",
};

export const isRefusal = (r: LinkCheck | LinkRefusal | object): r is LinkRefusal => 'code' in r;

const refuse = (code: LinkRefusal['code']): LinkRefusal => ({ code, error: REFUSALS[code] });

/** A new link: the address as it is stored, its label, and what was read there. */
export interface NewLink {
  url: string;
  condition: TrackerUrlCondition;
  /** 'unread': not loaded yet. 'box': the patient browser will read it. */
  read: ScrapeOutcome | 'unread' | 'box';
}

export function readingOf(outcome: ScrapeOutcome, url: string): LinkReading {
  const priced = 'price' in outcome;
  const page = (priced && outcome.readOnUrl) || outcome.finalUrl || url;
  return { name: outcome.title, price: priced ? outcome.price : null, currency: currencyFor(page), url: page };
}

/** The product keys of the new link: as pasted, and where it led. */
function keysOf(link: NewLink): string[] {
  const reading = typeof link.read === 'string' ? null : readingOf(link.read, link.url);
  const keys = [normalizeTrackerUrl(link.url), reading && normalizeTrackerUrl(reading.url)];
  return [...new Set(keys.filter((k): k is string => !!k))];
}

/** The patient browser's stores are added next to the old one, unless this link had its place before. */
const addedBeside = (link: NewLink, past: LinkPast): boolean => link.read === 'box' && !past.back;

/**
 * The currency a store's prices are in. A short link names no store until it
 * is followed: then it is that of the newest price that stands behind it (its
 * own, or one from a link it took the place of), or null when there is none.
 */
function currencyOf(store: TrackerUrl): string | null {
  const named = !isShortLinkUrl(store.url) || (store.page_key && store.page_key !== normalizeTrackerUrl(store.url));
  if (named) return currencyFor(store.page_key || store.url);
  const newest = getDb().prepare(`
    SELECT currency FROM price_history
    WHERE tracker_url_id = @id OR replaced_link IN (SELECT id FROM replaced_links WHERE store_id = @id)
    ORDER BY id DESC LIMIT 1
  `).pluck().get({ id: store.id }) as string | undefined;
  return newest ?? null;
}

/** Whether the link may take this store's place, and what its owner should know first. */
export function checkLink(tracker: Tracker, trackerUrlId: number, link: NewLink): LinkCheck | LinkRefusal {
  const stores = getTrackerUrlsForTracker(tracker.id);
  const old = stores.find(s => s.id === trackerUrlId);
  if (!old) return refuse('changed');

  const keys = keysOf(link);
  const isAt = (key: string | null | undefined) => !!key && keys.includes(key);
  // By address only: a link that has stopped leading to its page may be
  // replaced by one that leads to the same page.
  if (link.url === old.url || isAt(normalizeTrackerUrl(old.url))) return refuse('same_page');
  // A page can sell the product in several conditions: one store for each.
  if (stores.some(s => s.id !== old.id && s.condition === link.condition && (isAt(normalizeTrackerUrl(s.url)) || isAt(s.page_key)))) {
    return refuse('already_here');
  }

  const reading = typeof link.read === 'string' ? null : readingOf(link.read, link.url);
  const past = linkPast(old, keys, link.condition);
  const goes_back = past.back !== null;
  // The old store's prices go on under the new link, unless this is the way back.
  const has = currencyOf(old);
  if (link.read !== 'unread' && !goes_back && has !== null && (reading?.currency ?? currencyFor(link.url)) !== has) {
    return refuse('other_currency');
  }

  // As relabelStore: the user is saying what the item is.
  const turns_on = !addedBeside(link, past) && link.condition !== 'new' && tracker.count_all_conditions !== 1
    && old.condition === 'new' && !stores.some(s => s.id !== old.id && s.condition === 'new');
  const counts = link.condition === 'new' || tracker.count_all_conditions === 1 || turns_on;
  const price = reading?.price ?? null;
  return {
    reading,
    was_here: past.priced,
    goes_back,
    at_target: counts && price !== null && !!tracker.threshold_price && price <= tracker.threshold_price,
    counts,
    turns_on,
  };
}

/** Whether the owner confirmed what the server has read. */
export function sawThis(seen: LinkReading | null, reading: LinkReading | null): boolean {
  if (!seen || !reading) return seen === reading;
  return seen.name === reading.name && seen.price === reading.price && seen.currency === reading.currency
    && normalizeTrackerUrl(seen.url) === normalizeTrackerUrl(reading.url);
}

/**
 * Change the link, in one step. Everything is looked at again inside it, so
 * the second of two confirms, or one after a change in another tab, is
 * refused. Returns the new store, just created, and whether it was added next
 * to the old one: the caller records what was read there (or asks the patient
 * browser to read it).
 */
export function changeLink(
  trackerId: number,
  userId: number,
  trackerUrlId: number,
  link: NewLink & { read: ScrapeOutcome | 'box' },
): { store: TrackerUrl; added: boolean } | LinkRefusal {
  const db = getDb();
  return db.transaction(() => {
    const tracker = getTrackerById(trackerId, userId);
    const old = getTrackerUrlById(trackerUrlId);
    if (!tracker || !old) return refuse('changed');
    const check = checkLink(tracker, trackerUrlId, link);
    if (isRefusal(check)) return check;

    const keys = keysOf(link);
    const past = linkPast(old, keys, link.condition);
    const added = addedBeside(link, past);
    let store!: TrackerUrl;
    if (added) {
      store = addTrackerUrl(trackerId, link.url, link.condition);
    } else {
      cancelArmedIntentsForStore(old.id);
      changeWhatCounts(trackerId, () => {
        store = replaceTrackerUrl(old, link.url, link.condition, past);
        if (check.turns_on) {
          db.prepare(`UPDATE trackers SET count_all_conditions = 1, updated_at = datetime('now') WHERE id = ?`).run(trackerId);
        }
        return {};
      });
    }
    rejoinPast(store, keys, past);
    updateTrackerUrl(store.id, { quiet_price: 0 });
    refreshTrackerAggregates(trackerId);
    logger.info(
      { userId, trackerId, from: old.id, to: store.id, added, wasHere: check.was_here, goesBack: check.goes_back },
      'store_link_changed',
    );
    return { store: getTrackerUrlById(store.id)!, added };
  })();
}
