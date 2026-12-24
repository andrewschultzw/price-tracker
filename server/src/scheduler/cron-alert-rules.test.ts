import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';

vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn() }));
vi.mock('../net/egress.js', async original => ({ ...await original<object>(), notifyFetch: vi.fn() }));
vi.mock('../notifications/email-outbox.js', async original => ({ ...await original<object>(), enqueueEmailAlert: vi.fn(() => true) }));
vi.mock('../notifications/web-push.js', async original => ({ ...await original<object>(), sendWebPushPriceAlert: vi.fn(async () => true) }));

import { alertRulesView, setAlertRules } from '../db/alert-rules.js';
import { getDailyLows } from '../db/advice.js';
import { relabelStore, removeStore, setCountAllConditions } from '../db/condition-changes.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { changeLink } from '../db/link-change.js';
import { addTrackerUrl, createTracker, getNotificationHistory, getTrackerById, getTrackerUrlsForTracker, setSetting, updateTracker, upsertWebPushSubscription } from '../db/queries.js';
import { initializeSchema } from '../db/schema.js';
import { updateUser } from '../db/user-queries.js';
import { noteUserSeen } from '../auth/last-seen.js';
import { usualPriceOf } from '../ai/verdict.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { notifyFetch } from '../net/egress.js';
import { enqueueEmailAlert } from '../notifications/email-outbox.js';
import { sendWebPushPriceAlert } from '../notifications/web-push.js';
import { extractPrice } from '../scraper/extractor.js';
import { checkTrackerUrl } from './cron.js';

// Made-up data only. What the two newer alert rules send, through the whole
// check: from a reading to the message each channel gets.

const NTFY = 'https://ntfy.example/dana';
const HOOK = 'https://hook.example/in';
const DISCORD = 'https://discord.com/api/webhooks/fake';

let userId: number;
let item: number;
/** Channels that refuse what is sent to them. */
let down: Set<string>;

const db = () => getDb();
const stores = () => getTrackerUrlsForTracker(item).map(s => s.id);
const channelOf = (url: string) => (url.startsWith('https://ntfy') ? 'ntfy' : url === HOOK ? 'webhook' : 'discord');

/** Let days pass: everything that has happened is that much longer ago. */
function wait(days: number): void {
  const by = `-${days} days`;
  db().prepare('UPDATE price_history SET scraped_at = datetime(scraped_at, ?)').run(by);
  db().prepare('UPDATE notifications SET sent_at = datetime(sent_at, ?)').run(by);
  db().prepare("UPDATE trackers SET rule_state = json_set(rule_state, '$.resumedAt', datetime(json_extract(rule_state, '$.resumedAt'), ?)) WHERE json_extract(rule_state, '$.resumedAt') IS NOT NULL").run(by);
}

/** One check that reads this price; what each channel was sent for it. */
async function read(price: number, store: number = stores()[0], more: { strategy?: string; manual?: boolean } = {}) {
  const url = db().prepare('SELECT url FROM tracker_urls WHERE id = ?').pluck().get(store) as string;
  vi.mocked(extractPrice).mockResolvedValueOnce({ price, currency: 'USD', strategy: more.strategy ?? 'json-ld', finalUrl: url, title: null } as never);
  vi.mocked(notifyFetch).mockClear();
  await checkTrackerUrl(store, more.manual);
  return Object.fromEntries(vi.mocked(notifyFetch).mock.calls.map(([to, init]) =>
    [channelOf(String(to)), JSON.parse(String((init as { body: string }).body))]));
}
/** The same, as the one ntfy text: its title and lines without the deal's strength, or null. */
async function said(...args: Parameters<typeof read>): Promise<string | null> {
  const { ntfy } = await read(...args);
  if (!ntfy) return null;
  const lines = (ntfy.message as string).split('\n\n').filter(l => /^(Now|📉|📦)/u.test(l));
  return [ntfy.title.replace(/^\[[A-Z ]+\] /, ''), ...lines].join(' | ');
}

function seed(price: number, days: number, store: number = stores()[0], currency = 'USD'): void {
  const add = db().prepare("INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, scraped_at) VALUES (?, ?, ?, ?, 'json-ld', datetime('now', ?))");
  for (let d = days; d >= 1; d--) add.run(item, store, price, currency, `-${d} days`);
  db().prepare("UPDATE tracker_urls SET last_price = ?, availability = 'in_stock' WHERE id = ?").run(price, store);
  db().prepare('UPDATE trackers SET last_price = ? WHERE id = ?').run(price, item);
}
/** One check that finds the store sold out. */
async function soldOut(store: number = stores()[0]): Promise<void> {
  vi.mocked(extractPrice).mockResolvedValueOnce({ outOfStock: true, finalUrl: 'https://shop.example/lamp', title: null } as never);
  vi.mocked(notifyFetch).mockClear();
  await checkTrackerUrl(store);
  expect(getTrackerUrlsForTracker(item).find(s => s.id === store)!.availability).toBe('out_of_stock');
  expect(vi.mocked(notifyFetch)).not.toHaveBeenCalled();
}
const rules = (below: number | null, drop: boolean) => setAlertRules(item, { below_usual_pct: below, any_drop: drop });
const cooldown = (hours: number) => setSetting('ntfy_cooldown_hours', String(hours), userId);

beforeEach(() => {
  vi.clearAllMocks();
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const made = new Database(':memory:');
  made.pragma('foreign_keys = ON');
  _setDbForTesting(made);
  initializeSchema();
  userId = Number(made.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example', 'h', 'Dana')").run().lastInsertRowid);
  setSetting('ntfy_url', NTFY, userId);
  cooldown(0);
  down = new Set();
  vi.mocked(notifyFetch).mockImplementation(async to => new Response('', { status: down.has(channelOf(String(to))) ? 500 : 200 }) as never);
  item = createTracker({ name: 'Made-up lamp', url: 'https://shop.example/lamp', user_id: userId }).id;
  db().prepare("UPDATE trackers SET low_alert_mode = 'off'").run();
  seed(45, 20);
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('any drop', () => {
  beforeEach(() => rules(null, true));

  it('says both prices, once', async () => {
    expect(await said(45)).toBeNull();
    expect(await said(42.5)).toBe('Price Drop: Made-up lamp @ shop.example | Now $42.50 | 📉 Dropped from $45.00 to $42.50');
    expect(await said(42.5)).toBeNull();
  });

  it('needs 1% and 25 cents, and small drops add up', async () => {
    expect(await said(44.8)).toBeNull();
    expect(await said(44.56)).toBeNull();
    expect(await said(44.55)).toContain('Dropped from $45.00 to $44.55');
    item = createTracker({ name: 'Made-up bulb', url: 'https://shop.example/bulb', user_id: userId }).id;
    seed(10, 5);
    rules(null, true);
    expect(await said(9.76)).toBeNull();
    expect(await said(9.75)).toContain('Dropped from $10.00 to $9.75');
  });

  it('one high reading makes no news; two do, from the lower of them', async () => {
    expect([await said(60), await said(45), await said(60), await said(45)]).toEqual([null, null, null, null]);
    await said(60);
    await said(55);
    expect(await said(45)).toContain('Dropped from $55.00 to $45.00');
  });

  it('a price that flips between two values is told once in 30 days, with no cooldown', async () => {
    const flip = async () => [await said(45), await said(45), await said(40), await said(40)].map(m => m !== null);
    expect(await flip()).toEqual([false, false, true, false]);
    for (let i = 0; i < 5; i++) {
      wait(5);
      expect(await flip()).toEqual([false, false, false, false]);
    }
    // Lower than what was told is news, and from the price before the drop.
    await said(45);
    await said(45);
    expect(await said(38)).toContain('Dropped from $45.00 to $38.00');
    wait(31);
    expect(await flip()).toEqual([false, false, true, false]);
  });

  it('a flip that stays down is not news when the 30 days are over', async () => {
    await said(40);
    await said(45);
    await said(45);
    expect(await said(40)).toBeNull();
    wait(31);
    expect(await said(40)).toBeNull();
  });

  it('a drop during a cooldown is sent after it, if it is still there', async () => {
    cooldown(72);
    expect(await said(42)).toContain('from $45.00 to $42.00');
    wait(1);
    expect(await said(40)).toBeNull();
    wait(3);
    expect(await said(40)).toContain('from $42.00 to $40.00');
    wait(1);
    expect(await said(35)).toBeNull();
    await said(40);
    wait(3);
    expect(await said(40)).toBeNull();
  });

  it('a send that fails everywhere leaves the drop news; one channel that took it is enough', async () => {
    down.add('ntfy');
    expect(await said(42)).not.toBeNull();
    expect(db().prepare('SELECT COUNT(*) FROM notifications').pluck().get()).toBe(0);
    down.clear();
    expect(await said(42)).toContain('from $45.00 to $42.00');

    setSetting('discord_webhook_url', DISCORD, userId);
    down.add('ntfy');
    expect(Object.keys(await read(40)).sort()).toEqual(['discord', 'ntfy']);
    down.clear();
    expect(await read(40)).toEqual({});
  });

  it('a possible misread waits for a second look, and leaves nothing behind when it was one', async () => {
    expect(await said(4.5)).toBeNull();
    expect(await said(45)).toBeNull();
    expect(await said(45)).toBeNull();
    expect(await said(44)).toContain('from $45.00 to $44.00');
    await said(4.4);
    expect(await said(4.4)).toContain('from $44.00 to $4.40');
  });

  it('a low price that waits does not confirm one far below it, also not for the target', async () => {
    updateTracker(item, { threshold_price: 15 });
    expect([await said(20), await said(4.5)]).toEqual([null, null]);
    expect(await said(4.5)).toContain('target $15.00');
  });

  it('a held reading is no news and changes nothing', async () => {
    const before = db().prepare('SELECT rule_state FROM trackers').pluck().get() as string;
    // Twice: the second one is past the wait for a possible misread.
    for (let i = 0; i < 2; i++) expect(await said(20, undefined, { strategy: 'css-patterns' })).toBeNull();
    expect(db().prepare('SELECT source FROM price_history ORDER BY id DESC LIMIT 1').pluck().get()).toBe('css-patterns-held');
    const { reading: _a, away: _c, ...was } = JSON.parse(before);
    const { reading: _b, away: _d, ...is } = JSON.parse(db().prepare('SELECT rule_state FROM trackers').pluck().get() as string);
    expect(is).toEqual(was);
    expect(await said(43)).toContain('from $45.00 to $43.00');
  });

  it("goes by yen in yen", async () => {
    item = createTracker({ name: 'Made-up kettle', url: 'https://www.amazon.co.jp/dp/B0MADEUP01', user_id: userId }).id;
    seed(1000, 5, undefined, 'JPY');
    rules(null, true);
    expect(alertRulesView(item, null)!.smallest_drop).toEqual({ amount: 25, pct: 1 });
    expect(await said(976)).toBeNull();
    expect(await said(975)).toContain('Dropped from ¥1000 to ¥975');
  });
});

describe('X% below its usual price', () => {
  beforeEach(() => rules(15, false));

  it('is sent on crossing, and again only after two readings above', async () => {
    expect(await said(38.26)).toBeNull();
    expect(await said(38.25)).toBe('Below Usual Price: Made-up lamp @ shop.example | Now $38.25 | 📉 15% below its usual $45.00');
    expect([await said(38), await said(30), await said(45), await said(38)]).toEqual([null, null, null, null]);
    await said(45);
    await said(45);
    expect(await said(36)).toContain('20% below its usual $45.00');
  });

  it('a price already told is not news again for 30 days, however often it crosses', async () => {
    rules(15, true);
    const round = async () => [await said(38), await said(45), await said(45)].map(m => m !== null);
    expect(await round()).toEqual([true, false, false]);
    for (let i = 0; i < 3; i++) {
      wait(5);
      expect(await round()).toEqual([false, false, false]);
    }
    expect(await said(37)).toContain('18% below its usual $45.00');
    await said(45);
    await said(45);
    wait(31);
    expect(await said(38)).toContain('16% below its usual $45.00');
  });

  it('a crossing that was not sent is not blamed on a line that moved since', async () => {
    expect([await said(4.5), await said(40)]).toEqual([null, null]);
    db().prepare('UPDATE price_history SET price = 50 WHERE price = 45').run();
    expect(await said(40)).toBeNull();
    expect(alertRulesView(item, 50)!.below_usual_state).toBe('passed');
    expect(await said(39)).toContain('22% below its usual $50.00');
  });

  it('a misread while the line has passed the price is no drop afterwards either', async () => {
    await said(40);
    db().prepare('UPDATE price_history SET price = 50 WHERE price = 45').run();
    expect([await said(40), await said(4.5), await said(40)]).toEqual([null, null, null]);
    expect(alertRulesView(item, 50)!.below_usual_state).toBe('passed');
    expect(await said(39)).toContain('22% below its usual $50.00');
  });

  it('waits while there are too few prices, and the page is told so', async () => {
    db().prepare("DELETE FROM price_history WHERE scraped_at < datetime('now', '-10 days')").run();
    expect(alertRulesView(item, null)).toMatchObject({ below_usual_state: 'waiting', below_usual_at: null, usual_price: null });
    expect(await said(30)).toBeNull();
    // The first usual price finds it below the line already: no news, the next drop is.
    wait(6);
    expect(await said(30)).toBeNull();
    expect(alertRulesView(item, 45)!.below_usual_state).toBe('passed');
    expect(await said(29)).toContain('its usual $45.00');
  });

  it('sends nothing when the usual price alone moves the line; the next real drop is sent', async () => {
    await said(40);
    db().prepare('UPDATE price_history SET price = 50 WHERE price = 45').run();
    expect(await said(40)).toBeNull();
    expect(alertRulesView(item, 50)).toMatchObject({ below_usual_state: 'passed', below_usual_at: 42.5 });
    // A wrong high reading in between makes no difference.
    await said(60);
    expect(await said(40)).toBeNull();
    expect(await said(39.8)).toBeNull();
    expect(await said(39.6)).toContain('21% below its usual $50.00');
    expect(alertRulesView(item, 50)!.below_usual_state).toBe('told');
  });

  it('a possible misread neither counts as crossing the line nor hides the next real one', async () => {
    expect([await said(4.5), await said(45)]).toEqual([null, null]);
    expect(await said(38)).toContain('16% below its usual $45.00');
  });

  it.each([
    ['two misreads in a row', [20, 4.5, 40]],
    ['a misread and then a few cents less', [4.5, 39.9]],
    ['a misread, and a few cents less twice', [4.5, 39.9, 4.5, 39.8]],
    ['a misread and one wrong high price', [4.5, 60, 40]],
  ])('after the line has passed the price, %s are no drop', async (_, prices) => {
    await said(40);
    db().prepare('UPDATE price_history SET price = 50 WHERE price = 45').run();
    expect(await said(40)).toBeNull();
    for (const p of prices) expect(await said(p)).toBeNull();
    expect(alertRulesView(item, 50)!.below_usual_state).toBe('passed');
    // Small steps add up, from the price where the line passed it.
    expect(await said(39.6)).toContain('21% below its usual $50.00');
  });

  it('crossed during a cooldown: sent after it', async () => {
    cooldown(72);
    await said(38);
    await said(45);
    await said(45);
    wait(1);
    expect(await said(37)).toBeNull();
    expect(alertRulesView(item, 45)!.below_usual_state).toBe('crossed');
    // Just above the line and back: still not told.
    expect([await said(38.3), await said(37)]).toEqual([null, null]);
    wait(3);
    expect(await said(37)).toContain('18% below its usual $45.00');
  });
});

describe('several reasons at once', () => {
  it('one message, the strongest first', async () => {
    rules(15, true);
    expect(await said(36)).toBe('Below Usual Price: Made-up lamp @ shop.example | Now $36.00 | 📉 20% below its usual $45.00. Also: dropped from $45.00 to $36.00');
  });

  it('the target leads, with what is saved on it; a target not reached stays out', async () => {
    rules(15, true);
    updateTracker(item, { threshold_price: 37 });
    expect(await said(43)).toBe('Price Drop: Made-up lamp @ shop.example | Now $43.00 | 📉 Dropped from $45.00 to $43.00');
    expect(await said(36)).toBe('Price Drop: Made-up lamp @ shop.example | Now $36.00 (target $37.00, save $1.00) | 📉 20% below its usual $45.00. Also: dropped from $43.00 to $36.00');
    expect(db().prepare('SELECT alert_type, threshold_price FROM notifications ORDER BY id').all()).toEqual([
      { alert_type: 'digest', threshold_price: 0 }, { alert_type: 'threshold', threshold_price: 37 }]);
    expect(getNotificationHistory(userId).map(n => n.reason).sort()).toEqual([
      '20% below its usual $45.00. Dropped from $43.00 to $36.00', 'Dropped from $45.00 to $43.00']);
  });

  it('below usual comes before a 30 day low, which comes before any drop; the lowest ever before all', async () => {
    db().prepare("UPDATE trackers SET low_alert_mode = 'all'").run();
    seed(45, 40);
    rules(15, true);
    expect(await said(38)).toMatch(/\| 📉 16% below its usual \$45\.00\. Also: lowest price in 30 days \(prev\. \$45\.00 · 40 days tracked\); dropped from \$45\.00 to \$38\.00$/);
    expect(await said(37)).toMatch(/^Record Low: .*\| 📉 Lowest price in 30 days .*Also: dropped from \$38\.00 to \$37\.00$/);
    seed(45, 120);
    rules(null, true);
    rules(15, true);
    await said(45);
    await said(45);
    expect(await said(30)).toMatch(/^Record Low: .*Lowest price ever seen .*Also: 33% below/);
  });

  it('email and browser alerts name one old price: the reason\'s, not also the one before this check', async () => {
    setSetting('email_recipient', 'dana@household.example', userId);
    upsertWebPushSubscription({ user_id: userId, endpoint: 'https://push.example/1', p256dh_key: 'P', auth_key: 'A', device_label: null, user_agent: null });
    const sent = () => [vi.mocked(enqueueEmailAlert).mock.lastCall![0], vi.mocked(sendWebPushPriceAlert).mock.lastCall!] as const;
    rules(null, true);
    await said(60);
    await said(40);
    const [email, push] = sent();
    expect(email).toMatchObject({ oldPrice: null, low: { context: 'Dropped from $45.00 to $40.00' } });
    expect(push[0].last_price).toBeNull();
    expect(push[6]!.context).toBe('Dropped from $45.00 to $40.00');
    // Without one of the two rules both have it, as before.
    rules(null, false);
    updateTracker(item, { threshold_price: 39 });
    await said(38);
    expect(sent()[0]).toMatchObject({ oldPrice: 40, thresholdPrice: 39, low: null });
    expect(sent()[1][0].last_price).not.toBeNull();
  });

  it('back in stock leads', async () => {
    rules(null, true);
    db().prepare("UPDATE tracker_urls SET availability = 'out_of_stock'").run();
    expect(await said(40)).toMatch(/Back in Stock: Made-up lamp @ shop\.example \| Now \$40\.00 \| 📦 Back in stock at \$40\.00$/);
    expect(await said(40)).toBeNull();
  });

  it('the webhook gains the reasons, and nothing else changes', async () => {
    setSetting('generic_webhook_url', HOOK, userId);
    updateTracker(item, { threshold_price: 37 });
    const plain = (await read(36)).webhook;
    expect(plain).not.toHaveProperty('reasons');
    db().prepare('DELETE FROM notifications').run();
    await read(45);
    await read(45);
    rules(15, true);
    const { reasons, ...rest } = (await read(36)).webhook;
    expect(reasons).toEqual([
      { rule: 'below_usual', text: '20% below its usual $45.00', compared_with: 45 },
      { rule: 'any_drop', text: 'Dropped from $45.00 to $36.00', compared_with: 45 },
    ]);
    const same = { timestamp: '', confidence: null }; // its strength names how often this price was seen
    expect({ ...rest, ...same }).toEqual({ ...plain, ...same });
    expect(rest.record_low).toBeNull();
  });
});

describe('cooldowns between the two kinds', () => {
  it('any drop on Monday does not hold back the target on Tuesday; the target holds back both', async () => {
    cooldown(72);
    rules(null, true);
    updateTracker(item, { threshold_price: 40 });
    expect(await said(43)).toContain('Dropped from $45.00 to $43.00');
    wait(1);
    expect(await said(40)).toContain('target $40.00');
    wait(1);
    expect(await said(38)).toBeNull();
    wait(2);
    expect(await said(38)).toContain('target $40.00');
  });

  it('nor a record low or a restock', async () => {
    cooldown(72);
    seed(45, 40);
    rules(null, true);
    expect(await said(44)).not.toBeNull();
    db().prepare("UPDATE trackers SET low_alert_mode = 'all'").run();
    expect(await said(40)).toContain('Record Low');
    db().prepare('DELETE FROM notifications').run();
    db().prepare("UPDATE trackers SET low_alert_mode = 'off'").run();
    expect(await said(38)).not.toBeNull();
    db().prepare("UPDATE tracker_urls SET availability = 'out_of_stock'").run();
    expect(await said(38)).toContain('Back in Stock');
  });
});

describe('several stores', () => {
  let other: number;
  beforeEach(() => {
    other = addTrackerUrl(item, 'https://other.example/lamp', 'new').id;
    seed(50, 20, other);
    db().prepare('UPDATE trackers SET last_price = 45').run();
    rules(15, true);
  });

  it("goes by the item's price: a dearer store, or another at the same price, is no news", async () => {
    expect(await said(46, other)).toBeNull();
    expect(await said(45, other)).toBeNull();
    // The first store costs more now, the other one gives the price: still $45.
    expect([await said(60), await said(60), await said(45, other), await said(45, other)]).toEqual([null, null, null, null]);
    expect(await said(42, other)).toContain('Dropped from $45.00 to $42.00');
    expect(await said(42)).toBeNull();
  });

  it("a store's drop is no news while another one is cheaper, also when that one's own drop still waits", async () => {
    cooldown(72);
    expect(await said(43)).toContain('from $45.00 to $43.00');
    expect(await said(40)).toBeNull();
    expect(await said(41.5, other)).toBeNull();
    expect(await said(39, other)).toContain('from $43.00 to $39.00');
  });

  it("a store's price that the app doubts does not silence the others", async () => {
    for (let i = 0; i < 2; i++) expect(await said(20, undefined, { strategy: 'css-patterns' })).toBeNull();
    expect(await said(40, other)).toContain('Dropped from $50.00 to $40.00');
  });

  it("a store whose page the app keeps doubting is left out, and comes back with the price it had", async () => {
    rules(null, true);
    const doubted = () => said(150, undefined, { strategy: 'css-patterns' });
    await doubted();
    await said(60, other);
    await said(60, other);
    expect(await said(55, other)).toBeNull(); // doubted once: its $45 still counts
    await doubted();
    await said(55, other);
    expect(await said(50, other)).toContain('Dropped from $55.00 to $50.00');
    expect([await said(45), await said(45)]).toEqual([null, null]);
    await doubted();
    await doubted();
    await said(50, other);
    expect(await said(43)).toContain('Dropped from $45.00 to $43.00');
  });

  describe('a store that is left out and comes back', () => {
    const doubted = async (store?: number) => {
      for (let i = 0; i < 2; i++) expect(await said(150, store, { strategy: 'css-patterns' })).toBeNull();
    };
    beforeEach(() => rules(null, true));

    it('a drop that was not sent before it is still news after it', async () => {
      cooldown(72);
      expect(await said(43)).toContain('from $45.00 to $43.00');
      expect(await said(38)).toBeNull();
      await doubted();
      wait(4);
      expect(await said(38)).toContain('Dropped from $43.00 to $38.00');
    });

    it('so is one that waited as a possible misread, under both rules', async () => {
      rules(15, true);
      expect(await said(20)).toBeNull();
      await doubted();
      for (let i = 0; i < 2; i++) await said(60, other); // above the line meanwhile
      expect(await said(20)).toBeNull();
      expect(await said(20)).toMatch(/56% below its usual \$45\.00\. Also: dropped from \$45\.00 to \$20\.00/);
    });

    it('what its owner was told before it is not news again', async () => {
      rules(15, false);
      expect(await said(36)).not.toBeNull();
      wait(31);
      await doubted();
      for (let i = 0; i < 2; i++) await said(60, other);
      expect(await said(35)).toBeNull();
      expect(alertRulesView(item, 45)!.below_usual_state).toBe('told');
    });

    it("back at a higher price, it does not hide another store's drop", async () => {
      await doubted();
      for (let i = 0; i < 2; i++) await said(60, other);
      expect(await said(70)).toBeNull();
      expect(await said(50, other)).toContain('Dropped from $60.00 to $50.00');
    });

    it('back with one wrong high price, its old price is no drop', async () => {
      for (const high of [70, 50]) {
        await doubted();
        for (let i = 0; i < 2; i++) await said(60, other);
        expect([await said(high), await said(45), await said(45)]).toEqual([null, null, null]);
      }
    });

    it('also when it is left out again before its price was read twice', async () => {
      await doubted();
      for (let i = 0; i < 2; i++) await said(60, other);
      expect(await said(70)).toBeNull();
      await doubted();
      expect([await said(45), await said(45)]).toEqual([null, null]);
      expect(await said(43)).toContain('Dropped from $45.00 to $43.00');
      // Told at 43, left out twice more: 43 is no news, also when the 30 days are over.
      for (let i = 0; i < 2; i++) {
        await doubted();
        for (let j = 0; j < 2; j++) await said(60, other);
        wait(31);
        expect(await said(43)).toBeNull();
      }
    });

    it('nor is a drop lost that was not sent before it was left out again', async () => {
      rules(15, false);
      await doubted();
      down.add('ntfy');
      expect(await said(36)).not.toBeNull();
      await doubted();
      down.clear();
      expect(await said(36)).toContain('20% below its usual $45.00');
    });

    it.each([
      ['any drop', null, true, 40, 42, 'Dropped from $45.00 to $42.00'],
      ['below usual', 15, false, 33, 36, '20% below its usual $45.00'],
    ] as const)("nor one that another store's alert came before: %s", async (_, pct, drop, told, price, words) => {
      rules(pct, drop);
      await doubted();
      for (let i = 0; i < 2; i++) await said(60, other);
      expect(await said(70)).toBeNull();
      expect(await said(told, other)).not.toBeNull();
      await doubted();
      for (let i = 0; i < 2; i++) await said(60, other);
      expect(await said(price)).toContain(words);
    });

    it("another store's first drop right after it is sent", async () => {
      for (let i = 0; i < 2; i++) await said(60, other);
      await doubted();
      expect(await said(50, other)).toContain('Dropped from $60.00 to $50.00');
    });

    it('a rule switched on meanwhile says nothing about the price it comes back with', async () => {
      rules(null, false);
      for (let i = 0; i < 2; i++) await said(60, other);
      await doubted();
      rules(15, true);
      expect([await said(45), await said(45)]).toEqual([null, null]);
      await doubted();
      rules(20, true);
      expect([await said(45), await said(44)].map(m => m !== null)).toEqual([false, true]);
    });
  });

  it('a store that moved to another currency no longer sets the price', async () => {
    rules(null, true);
    db().prepare("INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source) VALUES (?, ?, 40, 'USD', 'json-ld'), (?, ?, 40, 'EUR', 'json-ld')").run(item, other, item, other);
    rules(null, false);
    rules(null, true);
    await said(45);
    db().prepare("INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source) VALUES (?, ?, 40, 'EUR', 'json-ld')").run(item, other);
    rules(null, false);
    rules(null, true);
    expect(await said(42)).toContain('Dropped from $45.00 to $42.00');
  });

  it('a misread at one store, corrected while another is cheaper, is not blamed on that one later', async () => {
    rules(15, false);
    for (const p of [44, 44]) await said(p, other);
    expect([await said(4.5), await said(45)]).toEqual([null, null]);
    db().prepare("UPDATE price_history SET price = 55 WHERE price IN (45, 50, 44) AND scraped_at < datetime('now', '-12 hours')").run();
    expect(await said(44, other)).toBeNull();
    expect(alertRulesView(item, 55)!.below_usual_state).toBe('passed');
  });

  it("nor does it announce another one's drop that still waits, at the same price", async () => {
    cooldown(72);
    expect(await said(43, other)).not.toBeNull();
    expect([await said(20, other), await said(20, other)]).toEqual([null, null]);
    for (let i = 0; i < 2; i++) expect(await said(20, undefined, { strategy: 'css-patterns' })).toBeNull();
    wait(4);
    expect(await said(20, other)).toBeNull(); // a possible misread once more
    expect(await said(20, other)).toContain('to $20.00');
  });

  it('a price told for a store that was a mistake, or does not count, does not hide a real drop', async () => {
    rules(null, true);
    const wrong = addTrackerUrl(item, 'https://wrong.example/thing', 'new').id;
    await said(45, wrong);
    expect(await said(40, wrong)).not.toBeNull();
    removeStore(wrong, item);
    expect(await said(40)).toContain('Dropped from $45.00 to $40.00');

    setCountAllConditions(item, true);
    const refurb = addTrackerUrl(item, 'https://refurb.example/lamp', 'refurb').id;
    await said(38, refurb);
    expect(await said(35, refurb)).not.toBeNull();
    setCountAllConditions(item, false);
    expect(await said(35)).toContain('Dropped from $40.00 to $35.00');
  });

  it("one store's wrong high reading, seen by another store's checks, makes no news", async () => {
    await said(60);
    for (let i = 0; i < 3; i++) expect(await said(50, other)).toBeNull();
    expect(await said(45)).toBeNull();
  });

  it('two stores that drop at the same moment send one message', async () => {
    let release!: () => void;
    vi.mocked(notifyFetch).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(new Response('') as never); }));
    const urls = ['https://shop.example/lamp', 'https://other.example/lamp'];
    for (const finalUrl of urls) vi.mocked(extractPrice).mockResolvedValueOnce({ price: 40, currency: 'USD', strategy: 'json-ld', finalUrl, title: null } as never);
    const first = checkTrackerUrl(stores()[0]);
    await vi.waitFor(() => expect(release).toBeDefined());
    await checkTrackerUrl(other);
    release();
    await first;
    expect(vi.mocked(notifyFetch)).toHaveBeenCalledTimes(1);
    expect(await said(40, other)).toBeNull();
  });

  it('a cheaper store that its owner adds sets where it starts from; a dearer one does not', async () => {
    const cheap = addTrackerUrl(item, 'https://cheap.example/lamp', 'new').id;
    expect(await said(30, cheap)).toBeNull();
    expect(await said(28, cheap)).toContain('Dropped from $30.00 to $28.00');
  });

  it('removing a store, counting other conditions and another label do the same', async () => {
    removeStore(stores()[0], item);
    expect(await said(50, other)).toBeNull();
    expect(await said(48, other)).toContain('Dropped from $50.00 to $48.00');

    const refurb = addTrackerUrl(item, 'https://refurb.example/lamp', 'refurb').id;
    await said(30, refurb);
    setCountAllConditions(item, true);
    expect(await said(30, refurb)).toBeNull();
    expect(await said(29, refurb)).toContain('Dropped from $30.00 to $29.00');
    relabelStore(refurb, item, userId, 'open_box');
    expect(await said(20, refurb)).toBeNull();
    expect(await said(19, refurb)).toContain('Dropped from $20.00 to $19.00');
  });
});

describe('sold-out stores', () => {
  let other: number;
  beforeEach(() => {
    other = addTrackerUrl(item, 'https://other.example/lamp', 'new').id;
    seed(60, 20, other);
    db().prepare('UPDATE trackers SET last_price = 45').run();
    rules(null, true);
  });

  it("are left out of the item's price, which stays as it is on its page", async () => {
    await soldOut();
    expect(getTrackerById(item)!.last_price).toBe(45);
    expect(alertRulesView(item, null)!.sold_out).toBe('some');
    expect(await said(50, other)).toContain('Dropped from $60.00 to $50.00');
  });

  it('also for "X% below usual": the next store to cross the line is news', async () => {
    rules(15, false);
    expect(await said(36)).not.toBeNull();
    await soldOut();
    expect(alertRulesView(item, 45)!.below_usual_state).toBe('above');
    expect(await said(34, other)).toContain('24% below its usual $45.00');
  });

  it.each([45, 40, 30, 55])('back at $%s, its restock alert is the news, not a drop', async price => {
    rules(15, true);
    await soldOut();
    expect(await said(price)).toMatch(/^Back in Stock: [^|]*\| Now [^|]*\| 📦 Back in stock at \$\d\d\.00$/);
    expect(await said(price)).toBeNull();
    expect(alertRulesView(item, 45)!.sold_out).toBeNull();
    expect(await said(28)).toContain(`ropped from $${price}.00 to $28.00`);
  });

  it('also when the app doubts the first price it is back with', async () => {
    rules(15, true);
    await soldOut();
    await said(150, undefined, { strategy: 'css-patterns' });
    expect([await said(36), await said(36)]).toEqual([null, null]);
    expect(await said(30)).toMatch(/📉 Dropped from \$36\.00 to \$30\.00$/);
  });

  it.each([
    ['twice after it is back', 0, 2],
    ['once before it sells out, and when it is back', 1, 1],
  ])('also when that happens %s', async (_, before, after) => {
    const doubted = () => said(150, undefined, { strategy: 'css-patterns' });
    for (let i = 0; i < before; i++) await doubted();
    await soldOut();
    for (let i = 0; i < after; i++) await doubted();
    expect([await said(45), await said(45)]).toEqual([null, null]);
    expect(await said(40)).toContain('Dropped from $45.00 to $40.00');
  });

  it('nor when the percentage is changed meanwhile', async () => {
    rules(15, true);
    await soldOut();
    await said(150, undefined, { strategy: 'css-patterns' });
    rules(20, true);
    expect([await said(45), await said(45)]).toEqual([null, null]);
  });

  it('back at a higher price than it had, less than that is a drop, from the price it is back with', async () => {
    await soldOut();
    expect(await said(55)).toContain('Back in stock at $55.00');
    expect(await said(46)).toContain('Dropped from $55.00 to $46.00');
  });

  it.each([[46, 'from $55.00 to $46.00'], [44, 'from $55.00 to $44.00']])('the same with a single store: then $%s', async (price, words) => {
    removeStore(other, item);
    await soldOut();
    expect(await said(55)).toContain('Back in stock at $55.00');
    expect(await said(price)).toContain(`Dropped ${words}`);
  });

  describe('one high reading sets where drops count from only when a store is back in stock with it', () => {
    const known = () => JSON.parse(db().prepare('SELECT rule_state FROM trackers').pluck().get() as string).known as number;
    const doubted = () => said(150, undefined, { strategy: 'css-patterns' });

    it('not a later one, nor one of a store that was never sold out', async () => {
      removeStore(other, item);
      expect([await said(55), await said(45)]).toEqual([null, null]);
      expect(known()).toBe(45);
      await soldOut();
      await said(45);
      expect([await said(55), await said(45)]).toEqual([null, null]);
      expect(known()).toBe(45);
    });

    it("the first one that isn't doubted, also when a doubted one came before it", async () => {
      removeStore(other, item);
      await soldOut();
      await doubted();
      expect(await said(55)).toBeNull();
      expect(await said(46)).toContain('Dropped from $55.00 to $46.00');
    });

    it('not a price the app doubts', async () => {
      removeStore(other, item);
      await soldOut();
      for (let i = 0; i < 3; i++) {
        await doubted();
        expect(known()).toBe(45);
      }
      // The first price it doesn't doubt is where they count from.
      expect(await said(55)).toBeNull();
      expect(known()).toBe(55);
      expect([await said(70), await said(55)]).toEqual([null, null]);
      expect(await said(46)).toContain('Dropped from $55.00 to $46.00');
    });

    it('not that of a store that is dearer than another', async () => {
      await soldOut();
      expect(known()).toBe(60);
      expect(await said(70)).toContain('Back in stock at $70.00');
      expect(known()).toBe(60);
      expect(await said(58, other)).toContain('Dropped from $60.00 to $58.00');
    });
  });

  it("another store's drop meanwhile is where the next one counts from", async () => {
    await soldOut();
    expect(await said(70)).toContain('Back in stock at $70.00');
    expect(await said(50, other)).toContain('Dropped from $60.00 to $50.00');
    expect(await said(47)).toContain('Dropped from $50.00 to $47.00');
  });

  it('back at a higher price than the others ask, it changes nothing', async () => {
    await soldOut();
    expect(await said(70)).toContain('Back in Stock');
    expect(await said(50, other)).toContain('Dropped from $60.00 to $50.00');
  });

  it('back while a cooldown holds its alert, its price is still no drop', async () => {
    cooldown(72);
    updateTracker(item, { threshold_price: 46 });
    expect(await said(45)).not.toBeNull();
    updateTracker(item, { threshold_price: null });
    await soldOut();
    expect([await said(40), await said(40)]).toEqual([null, null]);
    wait(4);
    expect([await said(40), await said(38)].map(m => m !== null)).toEqual([false, true]);
  });

  it('when every store is sold out nothing is sent and nothing starts over', async () => {
    rules(15, true);
    await soldOut();
    await soldOut(other);
    expect(alertRulesView(item, 45)).toMatchObject({ below_usual_state: 'above', sold_out: 'all' });
    const kept = JSON.parse(db().prepare('SELECT rule_state FROM trackers').pluck().get() as string);
    await soldOut();
    expect(JSON.parse(db().prepare('SELECT rule_state FROM trackers').pluck().get() as string)).toEqual(kept);
    expect(kept).toMatchObject({ known: 60, below: 'ready' });
    expect(await said(60, other)).toContain('Back in Stock');
    expect(await said(50, other)).toContain('Dropped from $60.00 to $50.00');
  });

  it('one that is dearer than the rest, or does not count, makes no difference', async () => {
    await soldOut(other);
    expect(alertRulesView(item, null)!.sold_out).toBeNull();
    expect(await said(43)).toContain('Dropped from $45.00 to $43.00');
    const refurb = addTrackerUrl(item, 'https://refurb.example/lamp', 'refurb').id;
    await said(20, refurb);
    await soldOut(refurb);
    expect(alertRulesView(item, null)!.sold_out).toBeNull();
    expect(await said(41)).toContain('Dropped from $43.00 to $41.00');
  });

  it('switching a rule on while one is sold out starts from the others', async () => {
    await soldOut();
    rules(null, false);
    rules(null, true);
    expect(await said(58, other)).toContain('Dropped from $60.00 to $58.00');
  });

  it('with every store sold out, a rule switched on says nothing about the first price', async () => {
    await soldOut();
    await soldOut(other);
    rules(15, false);
    rules(15, true);
    expect(await said(30)).toMatch(/📦 Back in stock at \$30\.00$/);
    expect(await said(30)).toBeNull();
    expect(await said(28)).toContain('Dropped from $30.00 to $28.00');
  });
});

describe('what the owner does', () => {
  it('switching a rule on says nothing about the price as it is, and the page is told', async () => {
    seed(30, 1);
    rules(15, true);
    expect(alertRulesView(item, 45)).toEqual({
      smallest_drop: { amount: 0.25, pct: 1 }, usual_price: 45, below_usual_pct: 15, below_usual_at: 38.25, below_usual_state: 'told', sold_out: null,
    });
    expect(await said(30)).toBeNull();
    expect(await said(29)).toBe('Price Drop: Made-up lamp @ shop.example | Now $29.00 | 📉 Dropped from $30.00 to $29.00');
  });

  it('switching one on leaves the other where it was', async () => {
    cooldown(72);
    rules(15, false);
    await said(38);
    await said(45);
    await said(45);
    expect(await said(37)).toBeNull();
    rules(15, true);
    wait(4);
    expect(await said(37)).toMatch(/18% below its usual \$45\.00$/);
  });

  it('switched off, nothing is sent and nothing is kept', async () => {
    rules(15, true);
    rules(null, false);
    expect(db().prepare('SELECT rule_state FROM trackers').pluck().get()).toBeNull();
    expect(await said(20)).toBeNull();
    expect(alertRulesView(item, 45)).toMatchObject({ below_usual_at: null, below_usual_state: null });
  });

  it('another link starts from its own first price', async () => {
    rules(15, true);
    const read1 = { price: 30, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://new.example/lamp', title: null } as never;
    changeLink(item, userId, stores()[0], { url: 'https://new.example/lamp', condition: 'new', read: read1 });
    expect(await said(30)).toBeNull();
    expect(await said(28)).toMatch(/📉 Dropped from \$30\.00 to \$28\.00$/);
  });

  it('also when that one is dearer', async () => {
    rules(null, true);
    const read1 = { price: 60, currency: 'USD', strategy: 'json-ld', finalUrl: 'https://new.example/lamp', title: null } as never;
    changeLink(item, userId, stores()[0], { url: 'https://new.example/lamp', condition: 'new', read: read1 });
    expect(await said(60)).toBeNull();
    expect(await said(55)).toContain('Dropped from $60.00 to $55.00');
  });

  it('going back to a link it had is no news either, though its own prices are lower', async () => {
    const other = addTrackerUrl(item, 'https://other.example/lamp', 'new').id;
    seed(60, 20, other);
    rules(null, true);
    const to = (url: string, price: number) => changeLink(item, userId, stores()[0], {
      url, condition: 'new', read: { price, currency: 'USD', strategy: 'json-ld', finalUrl: url, title: null } as never,
    });
    to('https://wrong.example/thing', 70);
    expect([await said(70), await said(60, other)]).toEqual([null, null]);
    to('https://shop.example/lamp', 45);
    expect(await said(45)).toBeNull();
    expect(await said(43)).toContain('Dropped from $45.00 to $43.00');
  });

  it.each([
    ['the item is paused', () => updateTracker(item, { status: 'paused' }), () => updateTracker(item, { status: 'active' })],
    ['its owner was away', () => db().prepare("UPDATE users SET paused_at = datetime('now')").run(),
      () => noteUserSeen({ ip: '' }, { id: userId, last_seen_at: null, paused_at: 'x', paused_reason: null })],
    ['the account was off', () => updateUser(userId, { is_active: 0 }), () => updateUser(userId, { is_active: 1 })],
  ])('after a pause (%s) the first price is only where it starts from, at each store', async (_, pause, resume) => {
    const other = addTrackerUrl(item, 'https://other.example/lamp', 'new').id;
    seed(45, 20, other);
    rules(15, true);
    pause();
    wait(3);
    resume();
    wait(1);
    expect([await said(40), await said(35, other)]).toEqual([null, null]);
    expect(await said(33, other)).toMatch(/📉 Dropped from \$35\.00 to \$33\.00$/);
  });

  it('the same when the rule is switched on after the pause, or with its end', async () => {
    updateTracker(item, { status: 'paused' });
    wait(20);
    updateTracker(item, { status: 'active' });
    rules(null, true);
    rules(null, false);
    rules(null, true);
    wait(1);
    expect(await said(40)).toBeNull();
    expect(await said(38)).toContain('Dropped from $40.00 to $38.00');
  });

  it('a store that failed for a while and comes back lower is a drop', async () => {
    rules(null, true);
    vi.mocked(extractPrice).mockRejectedValueOnce(new Error('no price found'));
    await checkTrackerUrl(stores()[0]);
    wait(6);
    expect(await said(40)).toContain('Dropped from $45.00 to $40.00');
  });
});

it('after an older build has checked the item, the first check only sets where it starts from', async () => {
  rules(15, true);
  db().prepare("INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source) VALUES (?, ?, 36, 'USD', 'json-ld')").run(item, stores()[0]);
  expect(await said(34)).toBeNull();
  expect(await said(32)).toMatch(/📉 Dropped from \$34\.00 to \$32\.00$/);
});

it('a minimum strength applies to these rules too, and the drop stays news', async () => {
  // It was cheaper before, and often at this price: not a strong deal.
  const add = db().prepare("INSERT INTO price_history (tracker_id, tracker_url_id, price, currency, source, scraped_at) VALUES (?, ?, ?, 'USD', 'json-ld', datetime('now', ?))");
  for (let d = 70; d >= 30; d--) add.run(item, stores()[0], d > 60 ? 30 : 44, `-${d} days`);
  seed(45, 3);
  rules(null, true);
  setSetting('ntfy_min_confidence', 'HIGH', userId);
  expect(await said(44)).toBeNull();
  setSetting('ntfy_min_confidence', 'LOW', userId);
  expect(await said(44)).toContain('Dropped from $45.00 to $44.00');
});

/**
 * The rules once more, told from the item's whole past instead of a state
 * kept between checks, and compared with the app over random readings.
 */
describe('against a separate model, over random readings', () => {
  function random(seedNo: number): () => number {
    let a = seedNo;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it.each(Array.from({ length: 24 }, (_, i) => i + 1))('sequence %i', async no => {
    const next = random(no);
    const pick = <T>(from: T[]): T => from[Math.floor(next() * from.length)];
    const pct = pick([null, 10, 15, 20]);
    const drop = pct === null || next() < 0.6;
    const hours = pick([0, 0, 30, 72]);
    cooldown(hours);
    const two = next() < 0.5;
    const past: Record<number, number[]> = { [stores()[0]]: [45, 45] };
    if (two) {
      const id = addTrackerUrl(item, 'https://other.example/lamp', 'new').id;
      seed(47, 20, id);
      db().prepare('UPDATE trackers SET last_price = 45').run();
      past[id] = [47, 47];
    }
    rules(pct, drop);

    // The model: days gone by, what was told and when, and where each rule stands.
    let day = 0;
    const told: { store: number; day: number; price: number; restock: boolean }[] = [];
    const sold = new Set<number>();
    let base = 45;
    let line: 'above' | 'due' | 'known' | number = 'above'; // a number: the line passed the price there
    let rose: number | null = null; // due, but at this price nothing had crossed
    // As it was when a store was left out, until that store was read twice again.
    const aside: Record<number, { base: number; line: typeof line; rose: number | null }> = {};
    const doubts: Record<number, number> = {}; // doubted readings in a row
    const counting = () => Object.fromEntries(Object.entries(past).filter(([s]) => (doubts[Number(s)] ?? 0) < 2 && !sold.has(Number(s))));
    const low = (of: Record<number, number[]>) => Math.min(...Object.values(of).flatMap(p => p.slice(-2)));
    const step = (from: number) => Math.max(0.25, from / 100) - 1e-9;
    const cost = () => Math.min(...Object.values(counting()).map(p => p[p.length - 1]));
    const lineAt = () => (pct === null ? -1 : (usualPriceOf(getDailyLows([item]).get(item)!, Date.now())! * (100 - pct)) / 100 + 1e-9);
    const goesUp = (at: number) => {
      if (Object.keys(counting()).length === 0) return;
      base = Math.max(base, low(counting()));
      if (low(counting()) > at) [line, rose] = ['above', null];
      if (line === 'due' && cost() > at) rose = Math.min(rose ?? cost(), cost());
    };

    for (let i = 0; i < 40; i++) {
      const store = pick(stores());
      if (next() < 0.1) {
        await soldOut(store);
        sold.add(store);
        goesUp(lineAt());
      }
      while (next() < 0.15) {
        down = new Set();
        const doubted = await said(16, store, { strategy: 'css-patterns' });
        const back = sold.delete(store);
        const quiet = told.some(t => t.restock && t.store === store && (day - t.day) * 24 < hours);
        expect({ i, back, sent: doubted !== null }).toEqual({ i, back, sent: back && !quiet });
        if (doubted !== null) told.push({ store, day, price: NaN, restock: true });
        const cost1 = cost();
        doubts[store] = (doubts[store] ?? 0) + 1;
        const kept = aside[store];
        if (doubts[store] === 2 && kept) {
          // Left out again before it was read twice: as at first, but for what was told since.
          if (kept.base !== -Infinity && past[store][past[store].length - 1] === cost1) {
            aside[store] = { ...(line === 'above' ? kept : { line, rose }), base: Math.min(kept.base, base) };
          }
        } else if (doubts[store] === 2) {
          if (past[store][past[store].length - 1] === cost1) aside[store] = { base, line, rose };
        }
        if (doubts[store] === 2) goesUp(lineAt());
        // Its next price is no drop, whatever it is.
        if (back) aside[store] = { base: -Infinity, line: 'known', rose: null };
      }
      const price = pick([45, 45, 44.9, 44, 42, 40, 40, 38.25, 38, 36, 34, 50, 60]);
      const fails = next() < 0.15;
      const last = past[store][past[store].length - 1];
      const isBack = doubts[store] >= 2;
      if (isBack) aside[store] ??= { base: last, line: 'above', rose: null };
      const lowBefore = Math.min(low(counting()), isBack ? last : Infinity);
      const restocked = sold.delete(store);
      doubts[store] = 0;
      past[store].push(price);
      const isPrice = price === cost();
      down = new Set(fails ? ['ntfy'] : []);
      const got = await said(price, store);
      const at = lineAt();

      const wasBack = restocked || aside[store]?.base === -Infinity;
      if (aside[store]) {
        base = Math.min(base, Math.max(aside[store].base, price));
        if (isPrice && price <= at && line !== 'known' && aside[store].line !== 'above') ({ line, rose } = aside[store]);
        if (!isBack) delete aside[store];
      }
      if (wasBack) {
        delete aside[store];
        if (isPrice) base = price; // its owner has just been told it is back at that
      }
      goesUp(at);
      const why: string[] = [];
      if (restocked) {
        // News of its own, unless a restock alert of this store was just sent.
        const quiet = told.some(t => t.restock && t.store === store && (day - t.day) * 24 < hours);
        expect({ i, store, price, got: got?.includes('Back in stock at') ?? null }).toEqual({ i, store, price, got: quiet ? null : true });
        expect(got ?? '').not.toMatch(/ropped from|its usual/);
        if (isPrice) {
          base = Math.min(base, price);
          if (price <= at) [line, rose] = ['known', null];
        }
        if (!quiet && !fails) {
          told.push({ store, day, price, restock: true });
          base = Math.min(base, price);
        }
        continue;
      }
      if (isPrice) {
        if (price <= at) {
          if (line === 'above') line = price < lowBefore ? 'due' : price;
          else if (typeof line === 'number' || (line === 'due' && rose !== null)) {
            const from: number = typeof line === 'number' ? line : rose!;
            [line, rose] = from > at || from - price >= step(from) ? ['due', from] : [from, null];
          }
          if (line === 'due') why.push('below its usual');
        }
        if (drop && base - price >= step(base)) {
          why.push(`ropped from $${base.toFixed(2)} to $${price.toFixed(2)}`);
        }
        if (why.length > 0 && told.some(t => day - t.day <= 30 && Math.abs(t.price - price) < step(Math.max(t.price, price)))) {
          why.length = 0;
          base = Math.min(base, price);
          if (price <= at) line = 'known';
        }
      }
      const cooling = told.some(t => t.store === store && (day - t.day) * 24 < hours);
      const expected = why.length > 0 && !cooling;
      expect({ i, store, price, sent: got !== null }).toEqual({ i, store, price, sent: expected });
      if (expected) {
        for (const w of why) expect(got).toContain(w);
        expect(got!.includes('usual')).toBe(why[0] === 'below its usual');
        if (!fails) {
          told.push({ store, day, price, restock: false });
          base = Math.min(base, price);
          if (why[0] === 'below its usual') line = 'known';
        }
      }
      const gone = pick([0, 0, 1, 2]);
      if (gone > 0) wait(gone);
      day += gone;
    }
  });
});

it('leaves an item with neither rule alone', async () => {
  expect(await said(20)).toBeNull();
  expect(getTrackerById(item)).toMatchObject({ below_usual_pct: null, any_drop: null, rule_state: null });
});
