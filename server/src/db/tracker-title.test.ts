import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { _setDbForTesting, getDb } from './connection.js';
import { initializeSchema } from './schema.js';
import { createTracker, getTrackerById } from './queries.js';
import { adoptScrapedTitle } from './tracker-title.js';

// All names, ids and addresses are made up.
const PLACEHOLDER = 'Amazon Product B0EXAMPLE1';
const URL1 = 'https://www.amazon.com/dp/B0EXAMPLE1';
const URL2 = 'https://www.amazon.com/dp/B0EXAMPLE2';

let userId: number;

function page(trackerId: number): { slug: string; display_name: string } {
  return getDb().prepare('SELECT slug, display_name FROM public_product_slugs WHERE tracker_id = ?').get(trackerId) as
    { slug: string; display_name: string };
}

function make(name: string, url: string) {
  const t = createTracker({ name, url, user_id: userId });
  return getTrackerById(t.id)!;
}

beforeEach(() => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  userId = Number(db.prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('t@example.com', 'h', 'T', 'user', 1)`,
  ).run().lastInsertRowid);
});

afterEach(() => _setDbForTesting(null));

describe('adoptScrapedTitle', () => {
  it('replaces a placeholder name on the tracker and its public page, keeping the slug', () => {
    const t = make(PLACEHOLDER, URL1);
    const slugBefore = page(t.id).slug;

    const r = adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');

    expect(r).toEqual({ renamedTracker: true, renamedPage: true });
    expect(getTrackerById(t.id)!.name).toBe('Example Widget 3000');
    expect(page(t.id)).toEqual({ slug: slugBefore, display_name: 'Example Widget 3000' });
  });

  it('never touches a name a person gave the tracker, or its page', () => {
    const t = make('My widget', URL1);

    const r = adoptScrapedTitle(t, t.normalized_url, 'Example Widget 3000');

    expect(r).toEqual({ renamedTracker: false, renamedPage: false });
    expect(getTrackerById(t.id)!.name).toBe('My widget');
    expect(page(t.id).display_name).toBe('My widget');
  });

  it('fixes a placeholder page even when this tracker has a real name', () => {
    // The first tracker for a product names its page; a later one added with a
    // real name must not leave the page stuck on the placeholder.
    const first = make(PLACEHOLDER, URL1);
    const second = make('Widget (mine)', URL1);

    const r = adoptScrapedTitle(second, second.normalized_url, 'Example Widget 3000');

    expect(r).toEqual({ renamedTracker: false, renamedPage: true });
    expect(getTrackerById(second.id)!.name).toBe('Widget (mine)');
    expect(getTrackerById(first.id)!.name).toBe(PLACEHOLDER); // that tracker's own scrape renames it
    expect(page(first.id).display_name).toBe('Example Widget 3000');
  });

  it('only touches the page for the key it is given, never a stale one', () => {
    // A tracker whose stored key still points at product 1 while the page it
    // just fetched is product 2 (a seller was swapped): product 1's page must
    // not take a title that came from product 2's page.
    const a = make(PLACEHOLDER, URL1);
    const b = make('Amazon Product B0EXAMPLE2', URL2);

    const r = adoptScrapedTitle(a, b.normalized_url, 'Text from another page');

    expect(r.renamedPage).toBe(true);
    expect(page(a.id).display_name).toBe(PLACEHOLDER);
    expect(page(b.id).display_name).toBe('Text from another page');
    expect(adoptScrapedTitle(a, null, 'Text from another page').renamedPage).toBe(false);
  });

  it('leaves everything alone for an unusable title', () => {
    const t = make(PLACEHOLDER, URL1);
    for (const bad of ['Amazon.com', 'Robot Check', null, '', 'ab']) {
      expect(adoptScrapedTitle(t, t.normalized_url, bad)).toEqual({ renamedTracker: false, renamedPage: false });
    }
    expect(getTrackerById(t.id)!.name).toBe(PLACEHOLDER);
  });

  it('loses to a rename that landed after the tracker was read', () => {
    const t = make(PLACEHOLDER, URL1);
    const stale = getTrackerById(t.id)!; // still says placeholder
    getDb().prepare('UPDATE trackers SET name = ? WHERE id = ?').run('Renamed by the user', t.id);

    const r = adoptScrapedTitle(stale, stale.normalized_url, 'Example Widget 3000');

    expect(r.renamedTracker).toBe(false);
    expect(getTrackerById(t.id)!.name).toBe('Renamed by the user');
  });

  it('does not rename a different product with the same kind of placeholder', () => {
    const a = make(PLACEHOLDER, URL1);
    const b = make('Amazon Product B0EXAMPLE2', URL2);

    adoptScrapedTitle(a, a.normalized_url, 'Example Widget 3000');

    expect(getTrackerById(b.id)!.name).toBe('Amazon Product B0EXAMPLE2');
    expect(page(b.id).display_name).toBe('Amazon Product B0EXAMPLE2');
  });
});
