import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import dns from 'dns';

// The page load and the alert senders are the only fakes: the queue, the gap
// between loads and the check that records the first price are the real ones.
vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
vi.mock('../notifications/discord.js', () => ({
  sendDiscordPriceAlert: vi.fn().mockResolvedValue(true),
  sendDiscordErrorAlert: vi.fn().mockResolvedValue(true),
}));

import { _resetForTests as resetCrypto, initSettingsCrypto } from '../crypto/settings-crypto.js';
import { addItem, undoItem } from '../app-keys/adds.js';
import { createAppKey } from '../app-keys/keys.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { adoptScrapedTitle } from '../db/tracker-title.js';
import { addTrackerUrl, createTracker, getTrackerUrlsForTracker, setSetting } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { isPlaceholderName } from '../lib/placeholder-name.js';
import { EgressBlockedError, policyForRole } from '../net/egress.js';
import { sendDiscordErrorAlert, sendDiscordPriceAlert } from '../notifications/discord.js';
import { enqueueSellerCheck, waitForBackgroundAlerts } from '../scheduler/cron.js';
import { getBlockedRetailerHosts } from '../scraper/blocked-retailers.js';
import { extractPrice, type ScrapeOutcome } from '../scraper/extractor.js';
import { _resetStoreGapForTests, noteLoad, previewTurn } from '../scraper/store-gap.js';
import {
  _resetGoesForTests, currentGo, GOES_PER_HOUR, KEEP_ENDED_MS, LINK_MAX_LENGTH, READ_LIMIT_MS, RETRY_FOR_MS, startGo, STARTS_PER_HOUR, stopAllGoes, stopGo,
  SLOW_LINKS_PER_DAY, type GoView, type StartResult,
} from './goes.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A link at a store of its own, unless told otherwise. Made-up addresses only. */
const link = (item: string, store = item) => `https://${store}.example/p/${item}`;
const links = (n: number, prefix = 'item') => Array.from({ length: n }, (_, i) => link(`${prefix}${i + 1}`));
const read = (url: string, over: object = {}) =>
  ({ price: 20, currency: 'USD', strategy: 'json-ld', finalUrl: url, title: `The ${new URL(url).pathname.slice(3)} thing`, ...over }) as ScrapeOutcome;

/** Every load so far: which page and when, in seconds since the start of the test. */
let loads: { url: string; at: number }[];
let t0: number;

/** How long a page takes, and what it gives. */
function pages(ms: number, give: (url: string) => ScrapeOutcome | Promise<ScrapeOutcome> = url => read(url)) {
  vi.mocked(extractPrice).mockImplementation(async url => {
    loads.push({ url, at: (Date.now() - t0) / SECOND });
    await new Promise(resolve => setTimeout(resolve, ms));
    return give(url);
  });
}

function seedUser(email: string, role = 'user'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', ?, 1)`,
  ).run(email, role).lastInsertRowid);
}
const started = (r: StartResult): GoView => {
  if ('refused' in r) throw new Error(`refused: ${r.refused}`);
  return r.go;
};
const go = (user = pat) => currentGo(user)!;
const states = (user = pat) => go(user).lines.map(l => l.state);
const items = (user = pat) => getDb().prepare('SELECT name FROM trackers WHERE user_id = ? ORDER BY id').pluck().all(user);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let pat: number;
let sam: number;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-01T12:00:00Z') });
  vi.clearAllMocks();
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  _resetGoesForTests();
  _resetStoreGapForTests();
  pat = seedUser('pat@example.test');
  sam = seedUser('sam@example.test');
  loads = [];
  t0 = Date.now();
  pages(SECOND);
});

afterEach(async () => {
  // Let whatever still runs come to its end before the next test's database.
  _resetGoesForTests();
  await pass(5 * MINUTE);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('a go', () => {
  it('adds an item for each link, with its name and price, one after the other', async () => {
    startGo(pat, 'key-00001', [link('kettle'), link('lamp')]);
    expect(states()).toEqual(['turn', 'waiting']);
    await pass(0);
    expect(states()).toEqual(['reading', 'waiting']);
    await pass(SECOND);
    expect(states()).toEqual(['added', 'reading']);
    await pass(SECOND);
    expect(go().ended).toBe('done');
    expect(go().lines[0]).toMatchObject({ state: 'added', name: 'The kettle thing', price: 20, currency: 'USD' });
    expect(items()).toEqual(['The kettle thing', 'The lamp thing']);
    // As one added by itself: new, and no target.
    expect(getDb().prepare('SELECT DISTINCT condition FROM tracker_urls').pluck().all()).toEqual(['new']);
    expect(getDb().prepare('SELECT DISTINCT threshold_price FROM trackers').pluck().all()).toEqual([null]);
  });

  it('says at once what needs no look', () => {
    createTracker({ user_id: pat, name: 'Mine', url: link('kettle') });
    startGo(pat, 'key-00001', [
      link('kettle'), 'a kettle', 'ftp://shop.example/x', 'javascript:alert(1)', `${link('long')}?${'x'.repeat(LINK_MAX_LENGTH)}`,
    ]);
    expect(states()).toEqual(['there', 'not_link', 'not_link', 'not_link', 'too_long']);
    expect(go().lines[0]).toMatchObject({ name: 'Mine', tracker_id: 1 });
    expect(go().ended).toBe('done');
    expect(extractPrice).not.toHaveBeenCalled();
  });

  it('an item another app added, asked for here too, is no longer that app\'s to undo', async () => {
    const made = createAppKey(pat, 'Helper');
    if (!made.ok) throw new Error('no key');
    const key = { id: made.summary.id, userId: pat };
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => cb(null, [{ address: '203.0.114.10', family: 4 }])) as typeof dns.lookup);
    for (const item of ['kettle', 'lamp', 'mug']) await addItem(key, `send-${item}`, { link: link(item), target: null, currency: null });
    lookup.mockRestore();
    // One by its link, one by the page a link leads to.
    pages(SECOND, () => read(link('lamp')));
    startGo(pat, 'key-00001', [link('kettle'), link('other')]);
    await pass(MINUTE);
    expect(states()).toEqual(['there', 'there']);
    // Named by its page after that: still theirs.
    adoptScrapedTitle({ id: 1, name: 'New item from kettle.example' }, null, 'The kettle');
    const undone = (ref: string) => { const a = undoItem(key, ref); return 'refused' in a ? a.refused : a.item.state; };
    expect([undone('send-kettle'), undone('send-lamp'), undone('send-mug')]).toEqual(['touched', 'touched', 'undone']);
  });

  it('so is one another app added while its link waited its turn', async () => {
    const made = createAppKey(pat, 'Helper');
    if (!made.ok) throw new Error('no key');
    const key = { id: made.summary.id, userId: pat };
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => cb(null, [{ address: '203.0.114.10', family: 4 }])) as typeof dns.lookup);
    startGo(pat, 'key-00001', [link('lamp'), link('kettle')]);
    await pass(0);
    await addItem(key, 'send-kettle', { link: link('kettle'), target: null, currency: null });
    lookup.mockRestore();
    await pass(MINUTE);
    expect([states(), loads.map(l => l.url)]).toEqual([['added', 'there'], [link('lamp')]]);
    expect(undoItem(key, 'send-kettle')).toEqual({ refused: 'touched' });
  });

  it('takes the same page twice in one paste once', async () => {
    startGo(pat, 'key-00001', [link('lamp'), `${link('lamp')}?utm_source=mail`]);
    await pass(MINUTE);
    expect(states()).toEqual(['added', 'twice']);
    expect(items()).toHaveLength(1);
  });

  it('finds an item the user has under the page a link leads to', async () => {
    createTracker({ user_id: pat, name: 'Mine', url: link('kettle') });
    createTracker({ user_id: sam, name: "Sam's", url: link('lamp') });
    pages(SECOND, url => read(url, { finalUrl: url.includes('short') ? link('kettle') : url }));
    startGo(pat, 'key-00001', [link('short'), link('lamp')]);
    await pass(MINUTE);
    expect(states()).toEqual(['there', 'added']); // what Sam has is none of Pat's business
    expect(go().lines[0]).toMatchObject({ tracker_id: 1, name: 'Mine' });
  });

  it('a page sold out is added; one with no name or no price is not', async () => {
    pages(SECOND, url => {
      if (url.includes('soldout')) return { outOfStock: true, finalUrl: url, title: 'Sold out thing' } as ScrapeOutcome;
      if (url.includes('noname')) return read(url, { title: null });
      throw new Error('Could not extract price from page');
    });
    startGo(pat, 'key-00001', [link('soldout'), link('noname'), link('noprice')]);
    await pass(MINUTE);
    expect(go().lines).toMatchObject([
      { state: 'added', name: 'Sold out thing', price: null },
      { state: 'unread', why: "We couldn't tell what the product is called." },
      { state: 'unread', why: "Couldn't find a price on this page." },
    ]);
    expect(items()).toEqual(['Sold out thing']);
  });

  it('goes on after a link that throws, hangs or may not be opened, and never says more than that', async () => {
    pages(SECOND, url => {
      if (url.includes('hangs')) return new Promise(() => {});
      if (url.includes('inside')) throw new EgressBlockedError('inside.example', '10.0.0.1', 'private');
      if (url.includes('throws')) throw new Error('connect ECONNREFUSED 10.1.2.3:8080');
      return read(url);
    });
    startGo(pat, 'key-00001', [link('hangs'), link('inside'), link('throws'), link('lamp')]);
    await pass(READ_LIMIT_MS);
    expect(states()[0]).toBe('unread');
    await pass(MINUTE);
    expect(states()).toEqual(['unread', 'not_allowed', 'unread', 'added']);
    expect(JSON.stringify(go())).not.toMatch(/10\.|ECONN/);
  });

  it("loads with its user's own rule on addresses, and gives up trying again", async () => {
    const boss = seedUser('boss@example.test', 'admin');
    startGo(pat, 'key-00001', [link('kettle')]);
    await pass(0);
    startGo(boss, 'key-00002', [link('lamp')]);
    await pass(MINUTE);
    const [pats, bosss] = vi.mocked(extractPrice).mock.calls.map(c => c[2]!);
    expect(pats.policy).toEqual(policyForRole('user'));
    expect(bosss.policy).toEqual(policyForRole('admin'));
    expect(policyForRole('user')).not.toEqual(policyForRole('admin'));
    expect(pats.retryUntil).toBe(t0 + RETRY_FOR_MS);
    expect(pats.sellerId).toBeUndefined(); // no AI for a preview
  });

  it('two links to one sold-out page make one item, unless that was deleted meanwhile', async () => {
    pages(SECOND, () => ({ outOfStock: true, finalUrl: link('mug'), title: 'Sold out mug' }) as ScrapeOutcome);
    startGo(pat, 'key-00001', [link('short1'), link('short2'), link('short3')]);
    await pass(2_500); // the third is loading
    expect(states()).toEqual(['added', 'there', 'reading']);
    expect(go().lines[1].tracker_id).toBe(go().lines[0].tracker_id);
    getDb().prepare('DELETE FROM trackers WHERE id = ?').run(go().lines[0].tracker_id);
    await pass(MINUTE);
    expect(states()).toEqual(['added', 'there', 'added']);
  });

  it('finds an item by any of its stores', async () => {
    const mine = createTracker({ user_id: pat, name: 'Mine', url: link('kettle') });
    addTrackerUrl(mine.id, link('kettle2'));
    startGo(pat, 'key-00001', [link('kettle2')]);
    expect(go().lines[0]).toMatchObject({ state: 'there', tracker_id: mine.id });
  });

  it('a price in the currency of the store the link leads to', async () => {
    pages(SECOND, url => read(url, { finalUrl: 'https://www.amazon.co.uk/dp/B0MADEUP01' }));
    startGo(pat, 'key-00001', [link('short')]);
    await pass(MINUTE);
    expect(go().lines[0]).toMatchObject({ state: 'added', currency: 'GBP' });
  });

  it('an unexpected failure of ours ends that link only', async () => {
    getDb().exec(`CREATE TRIGGER no_lamp BEFORE INSERT ON trackers WHEN NEW.name LIKE '%lamp%' BEGIN SELECT RAISE(ABORT, 'secret detail'); END`);
    startGo(pat, 'key-00001', [link('lamp'), link('kettle')]);
    await pass(MINUTE);
    expect(states()).toEqual(['unread', 'added']);
    expect(JSON.stringify(go())).not.toContain('secret');
  });

  it('waits five seconds between two pages of one store, not between stores', async () => {
    startGo(pat, 'key-00001', [link('a', 'shop'), link('b', 'shop'), link('c', 'other')]);
    await pass(MINUTE);
    expect(loads.map(l => l.at)).toEqual([0, 5, 6]);
  });

  it('is kept for an hour after it ends, not after it starts', async () => {
    pages(50 * SECOND);
    startGo(pat, 'key-00001', links(3));
    await pass(150 * SECOND);
    expect(go().ended).toBe('done');
    await pass(KEEP_ENDED_MS - SECOND);
    expect(currentGo(pat)).not.toBeNull();
    await pass(2 * SECOND);
    expect(currentGo(pat)).toBeNull();
  });
});

describe('starting', () => {
  it('two starts at the same moment make one go', async () => {
    const [a, b] = [startGo(pat, 'key-00001', links(2)), startGo(pat, 'key-00002', links(2))];
    expect(started(a).key).toBe('key-00001');
    expect(b).toEqual({ refused: 'running' });
    await pass(MINUTE);
    expect(items()).toHaveLength(2);
  });

  it('the same number again is the same go; with other links it is refused', async () => {
    started(startGo(pat, 'key-00001', links(2)));
    await pass(MINUTE);
    expect(started(startGo(pat, 'key-00001', links(2))).ended).toBe('done');
    expect(startGo(pat, 'key-00001', links(3))).toEqual({ refused: 'other_links' });
    expect(items()).toHaveLength(2);
    // Someone else's number is just a number.
    expect(started(startGo(sam, 'key-00001', links(1))).lines).toHaveLength(1);
  });

  it(`${GOES_PER_HOUR} an hour, not counting those with nothing to look at`, async () => {
    for (let i = 1; i <= GOES_PER_HOUR; i++) {
      started(startGo(pat, `key-0000${i}`, [link(`item${i}`)]));
      await pass(10 * SECOND);
    }
    started(startGo(pat, 'key-00004', [link('item1')]));
    expect(startGo(pat, 'key-00005', [link('item9')])).toEqual({ refused: 'goes' });
    started(startGo(sam, 'key-00005', [link('item9')]));
    await pass(60 * MINUTE);
    started(startGo(pat, 'key-00006', [link('item9')]));
  });

  it('60 links a day; links never looked at are given back', async () => {
    for (let i = 1; i <= 2; i++) {
      started(startGo(pat, `key-0000${i}`, links(20, `day${i}x`)));
      await pass(5 * MINUTE);
    }
    // Stopped during its first: 41 used.
    started(startGo(pat, 'key-00003', links(20, 'third')));
    await pass(500);
    stopGo(pat, 'key-00003');
    await pass(61 * MINUTE);
    expect(items()).toHaveLength(41);
    expect(startGo(pat, 'key-00004', links(20, 'fourth'))).toEqual({ refused: 'links', left: 19 });
    started(startGo(pat, 'key-00005', links(19, 'fourth')));
    await pass(24 * 60 * MINUTE);
    started(startGo(pat, 'key-00006', links(20, 'fifth')));
  });

  it('has a limit of its own on starts, whatever they were, for an hour', async () => {
    for (let i = 0; i < STARTS_PER_HOUR; i++) started(startGo(pat, `key-${10000 + i}`, ['nothing']));
    expect(startGo(pat, 'key-99999', ['nothing'])).toEqual({ refused: 'starts' });
    started(startGo(sam, 'key-99999', ['nothing']));
    await pass(61 * MINUTE);
    started(startGo(pat, 'key-99999', ['nothing']));
  });

  it('a store that never lets us read it is said at once', () => {
    startGo(pat, 'key-00001', ['https://www.' + getBlockedRetailerHosts()[0] + '/p/made-up']);
    expect(states()).toEqual(['blocked']);
    expect(go().ended).toBe('done');
  });
});

describe('stores that are not read here', () => {
  beforeEach(() => {
    vi.stubEnv('BROWSER_BOX_ENABLED', 'true');
    vi.stubEnv('BROWSER_BOX_TOKEN_SHA256', 'ab'.repeat(32));
    vi.stubEnv('BROWSER_BOX_HOSTS', 'slow.example');
  });

  it('one the patient browser reads: added without a load, to be named by its first check, and only a few a day', async () => {
    const boss = seedUser('boss@example.test', 'admin');
    started(startGo(boss, 'key-00001', Array.from({ length: SLOW_LINKS_PER_DAY + 2 }, (_, i) => link(`s${i}`, 'slow'))));
    await pass(MINUTE);
    expect(states(boss)).toEqual([...Array(SLOW_LINKS_PER_DAY).fill('added_later'), 'slow_limit', 'slow_limit']);
    expect(loads).toEqual([]);
    expect(go(boss).lines[0].name).toBe('New item from slow.example');
    expect(isPlaceholderName(go(boss).lines[0].name)).toBe(true);
    started(startGo(boss, 'key-00002', [link('s8', 'slow'), link('lamp')]));
    await pass(MINUTE);
    expect(states(boss)).toEqual(['slow_limit', 'added']);
    await pass(24 * 60 * MINUTE);
    started(startGo(boss, 'key-00003', [link('s8', 'slow')]));
  });

  it('those never added are given back', async () => {
    const boss = seedUser('boss@example.test', 'admin');
    startGo(boss, 'key-00001', [link('lamp'), ...Array.from({ length: SLOW_LINKS_PER_DAY }, (_, i) => link(`s${i}`, 'slow'))]);
    await pass(500);
    stopGo(boss, 'key-00001');
    await pass(MINUTE);
    startGo(boss, 'key-00002', Array.from({ length: SLOW_LINKS_PER_DAY }, (_, i) => link(`s${i}`, 'slow')));
    await pass(MINUTE);
    expect(states(boss)).toEqual(Array(SLOW_LINKS_PER_DAY).fill('added_later'));
  });

  it('for everyone else it is a store like any other', async () => {
    startGo(pat, 'key-00001', [link('s1', 'slow')]);
    await pass(MINUTE);
    expect(states()).toEqual(['added']);
  });
});

describe('during a go', () => {
  it('the same item added by hand is not added again', async () => {
    startGo(pat, 'key-00001', [link('kettle'), link('lamp')]);
    await pass(500);
    createTracker({ user_id: pat, name: 'By hand 1', url: link('kettle') }); // while its page loads
    createTracker({ user_id: pat, name: 'By hand 2', url: link('lamp') }); // before its turn
    await pass(MINUTE);
    expect(states()).toEqual(['there', 'there']);
    expect(items()).toEqual(['By hand 1', 'By hand 2']);
    expect(loads).toHaveLength(1);
  });

  it('Stop during a load finishes that link and leaves the rest', async () => {
    startGo(pat, 'key-00001', links(3));
    await pass(500);
    expect(stopGo(pat, 'key-00001')!.ended).toBeNull();
    await pass(MINUTE);
    expect(states()).toEqual(['added', 'not_done', 'not_done']);
    expect(go().ended).toBe('stopped');
    expect(loads).toHaveLength(1);
  });

  it('Stop while a link waits for its store ends the go at once, and others go on', async () => {
    startGo(pat, 'key-00001', [link('a', 'shop'), link('b', 'shop')]);
    startGo(sam, 'key-00002', [link('c', 'other')]);
    await pass(2_500);
    expect(states()).toEqual(['added', 'turn']);
    expect(stopGo(sam, 'key-00001')).toBeNull();
    expect(stopGo(pat, 'key-00001')!.ended).toBe('stopped');
    await pass(MINUTE);
    expect(states()).toEqual(['added', 'not_done']);
    expect(items(pat)).toHaveLength(1);
    expect(items(sam)).toHaveLength(1);
  });

  it('a restart in the middle: the go is gone, what was added stays, and the same links add only the rest', async () => {
    startGo(pat, 'key-00001', links(3));
    await pass(1_500); // the second page is loading
    stopAllGoes();
    await pass(MINUTE);
    expect(items()).toHaveLength(1);
    expect(loads).toHaveLength(2);
    _resetGoesForTests(); // the new process knows of none
    expect(currentGo(pat)).toBeNull();
    startGo(pat, 'key-00001', links(3));
    await pass(MINUTE);
    expect(states()).toEqual(['there', 'added', 'added']);
    expect(items()).toHaveLength(3);
  });

  it("a link that waits for its store holds up nobody else's", async () => {
    startGo(pat, 'key-00001', [link('a', 'shop'), link('b', 'shop')]);
    startGo(sam, 'key-00002', links(4, 'sam'));
    await pass(MINUTE);
    expect(loads.map(l => [new URL(l.url).pathname.slice(3), l.at])).toEqual([
      ['a', 0], ['sam1', 1], ['sam2', 2], ['sam3', 3], ['sam4', 4], ['b', 5],
    ]);
  });

  it('nor does one held up by previews, and a go started meanwhile begins at once', async () => {
    const more = setInterval(() => { void previewTurn(link('x', 'shop'), 99).catch(() => {}); }, 2 * SECOND);
    try {
      startGo(pat, 'key-00001', [link('a', 'shop'), link('b', 'shop')]);
      await pass(20 * SECOND);
      startGo(sam, 'key-00002', [link('lamp')]);
      await pass(2 * SECOND);
      expect(states(sam)).toEqual(['added']);
      expect(states(pat)).toEqual(['added', 'turn']);
      // Previews never stop, and still it gets its turn a minute after it began to wait.
      await pass(50 * SECOND);
      expect(states(pat)).toEqual(['added', 'added']);
      expect(loads.at(-1)!.at).toBeLessThanOrEqual(66);
    } finally {
      clearInterval(more);
    }
  });

  it('two users take turns, link by link', async () => {
    startGo(pat, 'key-00001', links(3, 'pat'));
    startGo(sam, 'key-00002', links(3, 'sam'));
    await pass(MINUTE);
    expect(loads.map(l => new URL(l.url).hostname.split('.')[0])).toEqual(['pat1', 'sam1', 'pat2', 'sam2', 'pat3', 'sam3']);
  });

  it.each([
    ['paused', "UPDATE users SET paused_at = '2026-12-01 12:00:00' WHERE id = ?"],
    ['turned off', 'UPDATE users SET is_active = 0 WHERE id = ?'],
    ['deleted', 'DELETE FROM users WHERE id = ?'],
  ])('an account %s in the middle ends the go: nothing more is added or loaded', async (_how, sql) => {
    startGo(pat, 'key-00001', links(3));
    await pass(1_500); // the second page is loading
    getDb().prepare(sql).run(pat);
    const before = items();
    await pass(MINUTE);
    expect(go().ended).toBe('account');
    expect(items()).toEqual(before);
    expect(states().slice(1)).toEqual(['not_done', 'not_done']);
    expect(loads).toHaveLength(2);
  });
});

it('an account turned off while its link waits for the store: nothing is loaded for it', async () => {
  startGo(pat, 'key-00001', [link('a', 'shop'), link('b', 'shop')]);
  await pass(2 * SECOND);
  getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(pat);
  await pass(MINUTE);
  expect(go().ended).toBe('account');
  expect(loads).toHaveLength(1);
});

describe('checks and a go', () => {
  /** Items with a store each, to check. */
  const stores = (n: number) => Array.from({ length: n }, (_, i) => {
    const t = createTracker({ user_id: sam, name: `Checked ${i}`, url: link(`checked${i}`) });
    return getTrackerUrlsForTracker(t.id)[0].id;
  });

  it('a check that comes while a go runs goes before its next link', async () => {
    pages(10 * SECOND);
    const [one, two, three] = stores(3);
    startGo(pat, 'key-00001', links(2));
    await pass(SECOND);
    for (const id of [one, two, three]) void enqueueSellerCheck(id);
    await pass(2 * MINUTE);
    // Two loads at a time: a check takes the free place at once, and the others go before the second link.
    expect(loads.map(l => [new URL(l.url).hostname.split('.')[0], l.at])).toEqual([
      ['item1', 0], ['checked0', 1], ['checked1', 10], ['checked2', 11], ['item2', 20],
    ]);
  });

  it('a check of the same store counts as a load of it, also one that began while the link was queued', async () => {
    pages(10 * SECOND);
    const t = createTracker({ user_id: sam, name: 'Checked', url: link('mug', 'shop') });
    const [busy1, busy2] = stores(2);
    void enqueueSellerCheck(busy1);
    void enqueueSellerCheck(busy2);
    startGo(pat, 'key-00001', [link('lamp', 'shop')]);
    void enqueueSellerCheck(getTrackerUrlsForTracker(t.id)[0].id);
    await pass(MINUTE);
    const at = (item: string) => loads.find(l => l.url === link(item, 'shop'))!.at;
    expect(at('mug')).toBe(10);
    expect(at('lamp')).toBeGreaterThanOrEqual(15);
  });

  it('a go never has more than one of the two places: a check starts at once while a page of the go hangs', async () => {
    pages(SECOND, url => (url.includes('hangs') ? new Promise<ScrapeOutcome>(() => {}) : read(url)));
    const [one, two, three] = stores(3);
    startGo(pat, 'key-00001', [link('hangs'), link('hangs2')]);
    startGo(sam, 'key-00002', [link('hangs3')]);
    await pass(10 * SECOND);
    for (const id of [one, two, three]) void enqueueSellerCheck(id);
    await pass(10 * SECOND);
    expect(loads.filter(l => l.url.includes('checked')).map(l => l.at)).toEqual([10, 11, 12]);
    await pass(3 * READ_LIMIT_MS);
  });

  it("a link's minute starts anew for the next one: only the first goes before a waiting check", async () => {
    pages(20 * SECOND);
    const ids = stores(12);
    let more = true;
    const again = (id: number): void => { if (more) void enqueueSellerCheck(id).then(() => again(id)); };
    ids.forEach(again);
    startGo(pat, 'key-00001', links(2));
    await pass(5 * MINUTE);
    more = false;
    const [first, second] = links(2).map(url => loads.find(l => l.url === url)!.at);
    expect(first).toBeGreaterThanOrEqual(60);
    expect(second - first).toBeGreaterThanOrEqual(80); // its own load, then a minute of letting checks go
    await pass(5 * MINUTE);
  });

  it('a link that is late already when it comes to the queue goes before the checks waiting there', async () => {
    pages(20 * SECOND, url => (url.includes('hangs') ? new Promise<ScrapeOutcome>(() => {}) : read(url)));
    // Its store is read by checks again and again meanwhile, so it waits outside the queue.
    noteLoad(link('b', 'shop'));
    const busy = setInterval(() => noteLoad(link('b', 'shop')), 3 * SECOND);
    startGo(pat, 'key-00001', [link('b', 'shop')]);
    await pass(55 * SECOND);
    stores(8).forEach(id => void enqueueSellerCheck(id));
    await pass(MINUTE);
    clearInterval(busy);
    expect(loads.find(l => l.url === link('b', 'shop'))!.at).toBe(75); // after the two then running, before the other six
    await pass(3 * MINUTE);
  });

  it('Stop while a link waits in the queue ends the go at once', async () => {
    pages(20 * SECOND);
    stores(6).forEach(id => void enqueueSellerCheck(id));
    startGo(pat, 'key-00001', links(2));
    startGo(sam, 'key-00002', [link('lamp')]);
    await pass(5 * SECOND);
    expect(stopGo(pat, 'key-00001')!.ended).toBe('stopped');
    await pass(3 * MINUTE);
    expect(states()).toEqual(['not_done', 'not_done']);
    expect(loads.some(l => l.url === link('item1'))).toBe(false);
    expect(states(sam)).toEqual(['added']);
  });

  it('20 items added together are not checked together from then on', async () => {
    startGo(pat, 'key-00001', links(20));
    await pass(10 * MINUTE);
    const offsets = getDb().prepare('SELECT jitter_minutes FROM trackers WHERE user_id = ?').pluck().all(pat) as number[];
    expect(offsets).toHaveLength(20);
    // Each has its own random 0 to 30 minutes on top of its six hours; 20 of them all on a few values doesn't happen.
    expect(new Set(offsets).size).toBeGreaterThan(5);
  });

  it("a sold-out check names only an item's own first store, and no public page", async () => {
    const t = createTracker({ user_id: pat, name: 'New item from slow.example', url: link('mug') });
    addTrackerUrl(t.id, link('mug2'));
    pages(SECOND, url => ({ outOfStock: true, finalUrl: url, title: url.includes('mug2') ? 'Other store' : 'The mug' }) as ScrapeOutcome);
    const [first, second] = getTrackerUrlsForTracker(t.id);
    void enqueueSellerCheck(second.id);
    await pass(MINUTE);
    expect(items()).toEqual(['New item from slow.example']);
    void enqueueSellerCheck(first.id);
    await pass(MINUTE);
    expect(items()).toEqual(['The mug']);
    expect(getDb().prepare('SELECT product_title FROM public_product_slugs').pluck().all()).toEqual([null]);
  });

  it('a check names an item that is sold out, too', async () => {
    const t = createTracker({ user_id: pat, name: 'New item from slow.example', url: link('mug') });
    pages(SECOND, url => ({ outOfStock: true, finalUrl: url, title: 'The mug' }) as ScrapeOutcome);
    void enqueueSellerCheck(getTrackerUrlsForTracker(t.id)[0].id);
    await pass(MINUTE);
    expect(items()).toEqual(['The mug']);
    // A name someone typed stays.
    getDb().prepare("UPDATE trackers SET name = 'For Mum' WHERE id = ?").run(t.id);
    void enqueueSellerCheck(getTrackerUrlsForTracker(t.id)[0].id);
    await pass(MINUTE);
    expect(items()).toEqual(['For Mum']);
  });

  it('checks that never stop coming hold a link up for a minute and the check then running, no longer', async () => {
    pages(20 * SECOND);
    const ids = stores(12);
    let more = true;
    const again = (id: number): void => { if (more) void enqueueSellerCheck(id).then(() => again(id)); };
    ids.forEach(again);
    startGo(pat, 'key-00001', links(1));
    await pass(100 * SECOND);
    more = false;
    const mine = loads.find(l => l.url === link('item1'))!;
    expect(mine.at).toBeGreaterThanOrEqual(60);
    expect(mine.at).toBeLessThanOrEqual(80);
    expect(states()).toEqual(['added']);
    await pass(5 * MINUTE);
  });
});

it('zero alerts for 20 adds, whatever the first prices are', async () => {
  setSetting('discord_webhook_url', 'https://discord.example/api/webhooks/made-up', pat);
  const old = createTracker({ user_id: pat, name: 'Old', url: link('old'), threshold_price: 5 });
  addTrackerUrl(old.id, link('old2'));
  startGo(pat, 'key-00001', links(20));
  await pass(10 * MINUTE);
  await waitForBackgroundAlerts(0);
  expect(states()).toEqual(Array(20).fill('added'));
  expect(sendDiscordPriceAlert).not.toHaveBeenCalled();
  expect(sendDiscordErrorAlert).not.toHaveBeenCalled();
  expect(getDb().prepare('SELECT COUNT(*) FROM notifications').pluck().get()).toBe(0);
});
