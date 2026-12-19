import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { initSettingsCrypto, _resetForTests as resetCrypto, slugRedirectKey } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { createTracker, getTrackerById, getSlugRedirect } from './queries.js';
import { adoptScrapedTitle } from './tracker-title.js';
import { titledSlug } from '../lib/public-name.js';

// All names, ids and addresses are made up.
const PLACEHOLDER = 'Amazon Product B0EXAMPLE1';
const URL1 = 'https://www.amazon.com/dp/B0EXAMPLE1';
const URL2 = 'https://www.amazon.com/dp/B0EXAMPLE2';

let userId: number;

function page(trackerId: number): { slug: string; product_title: string | null } {
  return getDb().prepare('SELECT slug, product_title FROM public_product_slugs WHERE tracker_id = ?').get(trackerId) as
    { slug: string; product_title: string | null };
}

function make(name: string, url: string) {
  const t = createTracker({ name, url, user_id: userId });
  return getTrackerById(t.id)!;
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('t@example.com', 'h', 'T', 'user', 1)`,
  ).run().lastInsertRowid);
});

afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('adoptScrapedTitle', () => {
  it("replaces a placeholder tracker name, titles the page, and moves the page's slug once (old slug redirects)", () => {
    const t = make(PLACEHOLDER, URL1);
    const slugBefore = page(t.id).slug;

    const r = adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');

    expect(r).toEqual({ renamedTracker: true, titledPages: 1, renamedSlugs: 1 });
    expect(getTrackerById(t.id)!.name).toBe('Example Widget 3000');
    const after = page(t.id);
    expect(after.product_title).toBe('Example Widget 3000');
    expect(after.slug).toMatch(/^example-widget-3000-[0-9a-f]{6}$/);
    expect(getSlugRedirect(slugBefore)).toBe(after.slug);
  });

  it('stores the old slug only as its keyed hash', () => {
    const t = make(PLACEHOLDER, URL1);
    const slugBefore = page(t.id).slug;
    adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');
    const stored = getDb().prepare('SELECT old_slug FROM public_product_slug_redirects').all() as { old_slug: string }[];
    expect(stored).toEqual([{ old_slug: slugRedirectKey(slugBefore) }]);
  });

  it('a title slug an old link still redirects from is skipped (the old link keeps its target)', () => {
    const t = make(PLACEHOLDER, URL1);
    const first = titledSlug('Example Widget 3000', t.normalized_url!, 0);
    getDb().prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 0)')
      .run(slugRedirectKey(first), 'made-up-elsewhere-abcdef');

    adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');

    expect(page(t.id).slug).toBe(titledSlug('Example Widget 3000', t.normalized_url!, 4));
    expect(getSlugRedirect(first)).toBe('made-up-elsewhere-abcdef');
  });

  it("titles the page but never touches a name a person gave the tracker", () => {
    const t = make('My widget', URL1);

    const r = adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');

    expect(r).toEqual({ renamedTracker: false, titledPages: 1, renamedSlugs: 1 });
    expect(getTrackerById(t.id)!.name).toBe('My widget');
    expect(page(t.id).product_title).toBe('Example Widget 3000');
  });

  it("a page's later, different title replaces the name but keeps the slug; the same title changes nothing", () => {
    const t = make('My widget', URL1);
    adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');
    const slug = page(t.id).slug;

    expect(adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000')).toEqual({ renamedTracker: false, titledPages: 0, renamedSlugs: 0 });
    expect(adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000 (2nd gen)')).toEqual({ renamedTracker: false, titledPages: 1, renamedSlugs: 0 });
    expect(page(t.id)).toEqual({ slug, product_title: 'Example Widget 3000 (2nd gen)' });
  });

  it('redirects every older slug to the newest one', () => {
    const t = make('My widget', URL1);
    const first = page(t.id).slug;
    // As if migration v34 had moved a label-bearing slug to this one.
    getDb().prepare('INSERT INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, 0)').run(slugRedirectKey('my-widget-old'), first);

    adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');

    const now = page(t.id).slug;
    expect(getSlugRedirect('my-widget-old')).toBe(now);
    expect(getSlugRedirect(first)).toBe(now);
  });

  it('only touches the page for the key it is given, never a stale one', () => {
    // A tracker whose stored key still points at product 1 while the page it
    // just fetched is product 2 (a seller was swapped): product 1's page must
    // not take a title that came from product 2's page.
    const a = make(PLACEHOLDER, URL1);
    const b = make('Amazon Product B0EXAMPLE2', URL2);

    const r = adoptScrapedTitle(a, b.normalized_url, 'Text from another page');

    expect(r.titledPages).toBe(1);
    expect(page(a.id).product_title).toBeNull();
    expect(page(b.id).product_title).toBe('Text from another page');
    expect(adoptScrapedTitle(a, null, 'Text from another page').titledPages).toBe(0);
  });

  it("never titles a page through the tracker it is bound to: only the page for the scraped key", () => {
    const t = make('My widget', URL1);
    // A page bound to the tracker but on another key (as migration v24 or
    // an older build could leave one): it may be another product.
    getDb().prepare(`UPDATE public_product_slugs SET normalized_url = 'amazon.com/dp/old-key' WHERE tracker_id = ?`).run(t.id);

    expect(adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000').titledPages).toBe(0);
    expect(page(t.id).product_title).toBeNull();
  });

  it("never retitles a titled page through its tracker once the page's key and the tracker's differ", () => {
    const t = make('My widget', URL1);
    adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');
    const before = page(t.id);
    // The page is still bound, but the tracker now reads another product.
    getDb().prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?').run('amazon.com/dp/b0example2', t.id);

    expect(adoptScrapedTitle(getTrackerById(t.id)!, 'amazon.com/dp/b0example2', 'Text from another page').titledPages).toBe(0);
    expect(page(t.id)).toEqual(before);
    // A new title read at the page's own key still lands.
    expect(adoptScrapedTitle(t, getDb().prepare('SELECT normalized_url FROM public_product_slugs').pluck().get() as string,
      'Example Widget 3000 (2nd gen)').titledPages).toBe(1);
  });

  it('leaves everything alone for an unusable title', () => {
    const t = make(PLACEHOLDER, URL1);
    for (const bad of ['Amazon.com', 'Robot Check', null, '', 'ab']) {
      expect(adoptScrapedTitle(t, t.normalized_url, bad)).toEqual({ renamedTracker: false, titledPages: 0, renamedSlugs: 0 });
    }
    expect(getTrackerById(t.id)!.name).toBe(PLACEHOLDER);
    expect(page(t.id).product_title).toBeNull();
  });

  it('loses to a rename that landed after the tracker was read', () => {
    const t = make(PLACEHOLDER, URL1);
    const stale = getTrackerById(t.id)!; // still says placeholder
    getDb().prepare('UPDATE trackers SET name = ? WHERE id = ?').run('Renamed by the user', t.id);

    const r = adoptScrapedTitle(stale, stale.normalized_url, 'Example Widget 3000');

    expect(r.renamedTracker).toBe(false);
    expect(getTrackerById(t.id)!.name).toBe('Renamed by the user');
  });

  it('does not rename or title a different product with the same kind of placeholder', () => {
    const a = make(PLACEHOLDER, URL1);
    const b = make('Amazon Product B0EXAMPLE2', URL2);

    adoptScrapedTitle(a, a.normalized_url, 'Example Widget 3000');

    expect(getTrackerById(b.id)!.name).toBe('Amazon Product B0EXAMPLE2');
    expect(page(b.id).product_title).toBeNull();
  });
});
