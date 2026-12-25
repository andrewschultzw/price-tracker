import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import dns from 'dns';

// The nightly inactivity job: the 60-day reminder, the 90-day pause, and
// that it is safe to rerun. Made-up users, stores and prices only.

const emailConfigured = { value: true };
vi.mock('../config.js', async orig => {
  const real = (await orig()) as Record<string, unknown> & { config: Record<string, unknown> };
  return {
    ...real,
    config: { ...real.config, publicUrl: 'https://prices.example.test' },
    isEmailConfigured: () => emailConfigured.value,
  };
});
vi.mock('../notifications/email.js', async orig => ({
  ...(await orig<typeof import('../notifications/email.js')>()),
  sendEmail: vi.fn(async () => undefined),
}));

// Lets a test make the tracker read behind the reminder email fail.
const trackerReadFails = { value: false };
vi.mock('../db/inactivity.js', async orig => {
  const real = await orig<typeof import('../db/inactivity.js')>();
  return {
    ...real,
    trackersForReminder: (userId: number) => {
      if (trackerReadFails.value) throw new Error('made-up read failure');
      return real.trackersForReminder(userId);
    },
  };
});

const { _setDbForTesting, getDb } = await import('../db/connection.js');
const { initializeSchema } = await import('../db/schema.js');
const { initSettingsCrypto, _resetForTests: resetCrypto } = await import('../crypto/settings-crypto.js');
const { createTracker, getDueTrackerUrls } = await import('../db/queries.js');
const { sendEmail } = await import('../notifications/email.js');
const { logger } = await import('../logger.js');
const { sha256 } = await import('../db/password-resets.js');
const { runInactivitySweep } = await import('./sweep.js');
const { sqlTime } = await import('../db/inactivity.js');
const { createAppKey } = await import('../app-keys/keys.js');
const { addItem, lookUp, undoItem } = await import('../app-keys/adds.js');

const DAY = 86_400_000;
const NOW = new Date('2027-03-01T03:00:00Z');
const at = (daysAgo: number, from: Date = NOW) => sqlTime(new Date(from.getTime() - daysAgo * DAY));
const later = (days: number) => new Date(NOW.getTime() + days * DAY);

function addUser(email: string, lastSeenDaysAgo: number | null, extra: Record<string, unknown> = {}): number {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, created_at) VALUES (?, 'h', ?, ?)`,
  ).run(email, email.split('@')[0], at(400)).lastInsertRowid);
  getDb().prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(lastSeenDaysAgo === null ? null : at(lastSeenDaysAgo), id);
  for (const [k, v] of Object.entries(extra)) getDb().prepare(`UPDATE users SET ${k} = ? WHERE id = ?`).run(v, id);
  return id;
}

type UserRow = { inactivity_reminded_at: string | null; paused_at: string | null; paused_reason: string | null;
  pause_token_hash: string | null; pause_token_expires_at: string | null };
const userRow = (id: number) => getDb().prepare(
  'SELECT inactivity_reminded_at, paused_at, paused_reason, pause_token_hash, pause_token_expires_at FROM users WHERE id = ?',
).get(id) as UserRow;
const audits = () => getDb().prepare('SELECT event, actor_user_id, target_id, detail FROM audit_log ORDER BY id').all();
const mails = () => vi.mocked(sendEmail).mock.calls.map(c => ({ to: c[0] as string, ...(c[1] as { subject: string; text: string; html: string }) }));
const tokenIn = (text: string) => /pause-account#t=([A-Za-z0-9_-]{43})/.exec(text)![1];

beforeEach(() => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  emailConfigured.value = true;
  trackerReadFails.value = false;
  vi.mocked(sendEmail).mockReset();
  vi.mocked(sendEmail).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});

describe('the 60-day reminder', () => {
  it('goes to a user unseen for 60 days, not 59, with a working pause link', async () => {
    const due = addUser('ada@example.test', 60);
    addUser('bo@example.test', 59.9);
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 1, paused: 0, failed: 0 });

    expect(mails()).toHaveLength(1);
    const mail = mails()[0];
    expect(mail.to).toBe('ada@example.test');
    expect(mail.subject).toBe('Still watching prices for you');
    const row = userRow(due);
    expect(row.inactivity_reminded_at).toBe(sqlTime(NOW));
    expect(row.pause_token_hash).toBe(sha256(tokenIn(mail.text)));
    expect(row.pause_token_expires_at).toBe(sqlTime(later(30)));
    expect(row.paused_at).toBeNull();
    // Audited with the account's id, never its address.
    expect(audits()).toEqual([{ event: 'user.inactivity_reminded', actor_user_id: null, target_id: due, detail: null }]);
  });

  it('counts from when the account was made for a user never seen', async () => {
    const id = addUser('never@example.test', null);
    expect((await runInactivitySweep(NOW)).reminded).toBe(1);
    expect(userRow(id).inactivity_reminded_at).toBe(sqlTime(NOW));
  });

  it('lists the top three trackers with their prices in their store\'s currency, below target first', async () => {
    const id = addUser('ada@example.test', 61);
    const add = (name: string, url: string, price: number | null, target: number | null, checkedDaysAgo: number) => {
      const t = createTracker({ name, url, threshold_price: target, user_id: id });
      getDb().prepare('UPDATE trackers SET last_price = ?, last_checked_at = ? WHERE id = ?').run(price, at(checkedDaysAgo), t.id);
      return t.id;
    };
    add('Old Kettle', 'https://shop.example/kettle', 30, 20, 5);
    add('UK Lamp', 'https://www.amazon.co.uk/dp/B000000001', 12.5, 15, 3);
    add('Fresh Mug', 'https://shop.example/mug', 9, null, 1);
    add('New Rug', 'https://shop.example/rug', null, 40, 0);
    const bought = add('Bought Pan', 'https://shop.example/pan', 5, 10, 0);
    getDb().prepare(`UPDATE trackers SET status = 'purchased' WHERE id = ?`).run(bought);

    await runInactivitySweep(NOW);
    const { text, html } = mails()[0];
    expect(text).toContain('Your 4 items are still watching prices');
    expect(text).toContain([
      '- UK Lamp: £12.50, below your target of £15.00',
      '- New Rug: no price yet',
      '- Fresh Mug: $9.00',
    ].join('\n'));
    expect(text).not.toContain('Old Kettle');
    expect(text).not.toContain('Bought Pan');
    expect(html).toContain('<li>UK Lamp: £12.50, below your target of £15.00</li>');
  });

  it('is sent once per stretch: not again on a rerun, nor on later nights', async () => {
    addUser('ada@example.test', 61);
    await runInactivitySweep(NOW);
    await runInactivitySweep(NOW);
    await runInactivitySweep(later(1));
    await runInactivitySweep(later(29));
    expect(mails()).toHaveLength(1);
  });

  it('a visit starts a new stretch, with its own reminder 60 days on', async () => {
    const id = addUser('ada@example.test', 61);
    await runInactivitySweep(NOW);
    getDb().prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(sqlTime(later(10)), id);
    await runInactivitySweep(later(69));
    expect(mails()).toHaveLength(1);
    await runInactivitySweep(later(70));
    expect(mails()).toHaveLength(2);
    expect(userRow(id).inactivity_reminded_at).toBe(sqlTime(later(70)));
  });

  it('skips admins, deactivated users and paused users', async () => {
    addUser('admin@example.test', 200, { role: 'admin' });
    addUser('off@example.test', 200, { is_active: 0 });
    addUser('paused@example.test', 200, { paused_at: at(5), paused_reason: 'link' });
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 0, paused: 0, failed: 0 });
    expect(mails()).toEqual([]);
  });

  it('a failed send gives the claim back, logs no address, and the next night retries', async () => {
    const id = addUser('ada@example.test', 61);
    const error = vi.spyOn(logger, 'error');
    vi.mocked(sendEmail).mockRejectedValueOnce(Object.assign(new Error('550 ada@example.test rejected'), { code: 'EENVELOPE', responseCode: 550 }));
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 0, paused: 0, failed: 1 });
    expect(userRow(id)).toMatchObject({ inactivity_reminded_at: null, pause_token_hash: null, pause_token_expires_at: null });
    expect(audits()).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ userId: id, undone: true, err: expect.objectContaining({ code: 'EENVELOPE', responseCode: 550 }) }),
      'inactivity: reminder not sent; the next night retries',
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('ada@example.test');

    expect((await runInactivitySweep(later(1))).reminded).toBe(1);
    expect(userRow(id).inactivity_reminded_at).toBe(sqlTime(later(1)));
  });

  it('a failed tracker read claims nothing, so nobody is later paused without a reminder', async () => {
    const id = addUser('ada@example.test', 61);
    const error = vi.spyOn(logger, 'error');
    trackerReadFails.value = true;
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 0, paused: 0, failed: 1 });
    expect(userRow(id)).toMatchObject({ inactivity_reminded_at: null, pause_token_hash: null, pause_token_expires_at: null });
    expect(audits()).toEqual([]);
    expect(mails()).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ userId: id }), 'inactivity: reminding failed');

    // Still failing 30 days on: no reminder went out, so no pause either.
    expect(await runInactivitySweep(later(30))).toEqual({ reminded: 0, paused: 0, failed: 1 });
    expect(userRow(id)).toMatchObject({ inactivity_reminded_at: null, paused_at: null });

    // Once the read works, they get the reminder (and still aren't paused).
    trackerReadFails.value = false;
    expect(await runInactivitySweep(later(31))).toEqual({ reminded: 1, paused: 0, failed: 0 });
    expect(userRow(id)).toMatchObject({ inactivity_reminded_at: sqlTime(later(31)), paused_at: null });
    expect(audits()).toEqual([{ event: 'user.inactivity_reminded', actor_user_id: null, target_id: id, detail: null }]);
  });

  it('a failed resend in a later stretch gives back the earlier reminder time', async () => {
    const id = addUser('ada@example.test', 61, { inactivity_reminded_at: at(200) });
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('down'));
    await runInactivitySweep(NOW);
    expect(userRow(id).inactivity_reminded_at).toBe(at(200));
  });

  it("says so when there are no items, and words one item right", async () => {
    addUser('none@example.test', 61);
    const one = addUser('one@example.test', 61);
    createTracker({ name: 'Solo Lamp', url: 'https://shop.example/lamp', threshold_price: null, user_id: one });
    await runInactivitySweep(NOW);
    const [none, single] = mails();
    expect(none.text).toContain("It's been a couple of months since you last checked in on Price Tracker. You don't have any items right now.");
    expect(none.text).not.toContain('- ');
    expect(single.text).toContain("Your 1 item is still watching prices, and here's what's happening with it right now:");
    expect(single.text).toContain('- Solo Lamp: no price yet');
  });

  it('does nothing at all when email is not set up', async () => {
    const id = addUser('ada@example.test', 200, { inactivity_reminded_at: at(100) });
    emailConfigured.value = false;
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 0, paused: 0, failed: 0 });
    expect(userRow(id).paused_at).toBeNull();
    expect(mails()).toEqual([]);
  });
});

describe('the 90-day pause', () => {
  it('pauses 30 days after the reminder, sends the paused email, and stops their checks', async () => {
    const id = addUser('ada@example.test', 60);
    const t = createTracker({ name: 'Lamp', url: 'https://shop.example/lamp', threshold_price: null, user_id: id });
    await runInactivitySweep(NOW);
    expect(getDueTrackerUrls().map(s => s.tracker_id)).toContain(t.id);

    expect((await runInactivitySweep(later(29))).paused).toBe(0);
    expect(await runInactivitySweep(later(30))).toEqual({ reminded: 0, paused: 1, failed: 0 });
    expect(userRow(id)).toEqual({
      inactivity_reminded_at: sqlTime(NOW), paused_at: sqlTime(later(30)), paused_reason: 'inactive',
      pause_token_hash: null, pause_token_expires_at: null,
    });
    const paused = mails()[1];
    expect(paused.subject).toBe('Your Price Tracker account is paused');
    expect(paused.text).toContain("we've paused your Price Tracker account and stopped checking prices on your 1 item. Nothing was deleted.");
    expect(paused.text).toContain('Sign in: https://prices.example.test/login');
    expect(audits()).toEqual([
      { event: 'user.inactivity_reminded', actor_user_id: null, target_id: id, detail: null },
      { event: 'user.paused', actor_user_id: null, target_id: id, detail: 'inactive' },
    ]);
    expect(getDueTrackerUrls().map(s => s.tracker_id)).not.toContain(t.id);

    // Nothing more on later nights.
    await runInactivitySweep(later(31));
    await runInactivitySweep(later(100));
    expect(mails()).toHaveLength(2);
  });

  it('never pauses without a reminder in this stretch first', async () => {
    const id = addUser('ada@example.test', 120, { inactivity_reminded_at: at(150) });
    // An old reminder from an earlier stretch doesn't count: this night reminds.
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 1, paused: 0, failed: 0 });
    expect(userRow(id).paused_at).toBeNull();
    expect((await runInactivitySweep(later(30))).paused).toBe(1);
  });

  it('a visit after the reminder means no pause', async () => {
    const id = addUser('ada@example.test', 60);
    await runInactivitySweep(NOW);
    getDb().prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(sqlTime(later(5)), id);
    await runInactivitySweep(later(30));
    expect(userRow(id).paused_at).toBeNull();
  });

  it('another app adding an item counts as being here; nothing else it does', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (...a: unknown[]) => void) => cb(null, [{ address: '203.0.114.10', family: 4 }])) as typeof dns.lookup);
    const time = (days: number) => later(days).getTime();
    const user = (email: string) => {
      const id = addUser(email, 70);
      const made = createAppKey(id, 'Helper');
      if (!made.ok) throw new Error('no key');
      return { id, userId: id, key: { id: made.summary.id, userId: id } };
    };
    const lamp = { link: 'https://shop.example/lamp', target: null, currency: null };
    const adding = user('ada@example.test');
    const asking = user('bo@example.test');
    createTracker({ name: 'Lamp', url: lamp.link, user_id: asking.id });
    await addItem(asking.key, 'send-old1', { ...lamp, link: 'https://shop.example/mug' }, time(-65));
    await addItem(adding.key, 'send-0001', lamp, time(-1));
    // Sent again, undone, looked up, there already, refused.
    await addItem(asking.key, 'send-old1', { ...lamp, link: 'https://shop.example/mug' }, time(-1));
    expect(lookUp(asking.key, 'send-old1')).toMatchObject({ item: { state: 'added' } });
    expect(await addItem(asking.key, 'send-0002', lamp, time(-1))).toMatchObject({ item: { state: 'already_there' } });
    expect(await addItem(asking.key, 'send-0003', { ...lamp, link: 'http://shop.example/x' }, time(-1))).toMatchObject({ refused: 'link_not_allowed' });
    expect(undoItem(asking.key, 'send-old1', time(-1))).toMatchObject({ item: { state: 'undone' } });

    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 1, paused: 0, failed: 0 });
    expect(mails().map(m => m.to)).toEqual(['bo@example.test']);
    expect((await runInactivitySweep(later(30))).paused).toBe(1);
    expect([userRow(adding.id).paused_at, userRow(asking.id).paused_at]).toEqual([null, sqlTime(later(30))]);
    // The day of the last sign-in stays what it is.
    expect(getDb().prepare('SELECT last_seen_at FROM users WHERE id = ?').pluck().get(adding.id)).toBe(at(70));
    // The add starts a stretch like any visit: a reminder, then a pause.
    expect(await runInactivitySweep(later(60))).toMatchObject({ reminded: 1, paused: 0 });
    // One more add after the reminder: no pause.
    await addItem(adding.key, 'send-0009', { ...lamp, link: 'https://shop.example/desk' }, time(80));
    expect((await runInactivitySweep(later(90))).paused).toBe(0);
    expect((await runInactivitySweep(later(140))).reminded).toBe(1);
    expect((await runInactivitySweep(later(170))).paused).toBe(1);
    // A paused account's key doesn't work, so an add can't wake it.
    expect(await addItem(adding.key, 'send-0010', { ...lamp, link: 'https://shop.example/pen' }, time(171))).toEqual({ refused: 'key' });
    expect(userRow(adding.id).paused_at).toBe(sqlTime(later(170)));
  });

  it('pauses even if the paused email fails, and says so in the log', async () => {
    const id = addUser('ada@example.test', 95, { inactivity_reminded_at: at(31) });
    const error = vi.spyOn(logger, 'error');
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('down'));
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 0, paused: 1, failed: 0 });
    expect(userRow(id).paused_reason).toBe('inactive');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ userId: id }), 'inactivity: account paused, but the "paused" email was not sent');
  });

  it('one user failing does not stop the others', async () => {
    addUser('first@example.test', 61);
    addUser('second@example.test', 61);
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('down'));
    expect(await runInactivitySweep(NOW)).toEqual({ reminded: 1, paused: 0, failed: 1 });
  });
});
