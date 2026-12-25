import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import type express from 'express';
import request from 'supertest';

// No page is ever loaded here: a go that has begun stays at its first link,
// until the test is over.
const loading = vi.hoisted(() => [] as (() => void)[]);
vi.mock('../scraper/extractor.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../scraper/extractor.js')>()),
  extractPrice: vi.fn(),
}));

import { createApp } from '../app.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { _resetForTests as resetCrypto, initSettingsCrypto } from '../crypto/settings-crypto.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { _resetGoesForTests, LINKS_PER_GO } from '../many-links/goes.js';
import { extractPrice } from '../scraper/extractor.js';
import { _resetStoreGapForTests } from '../scraper/store-gap.js';

const MANY = '/api/trackers/many';
const KEY = 'made-up-key-1';
const LINKS = ['https://shop.example/p/kettle', 'https://shop.example/p/lamp'];

let app: express.Express;
let pat: string;
let sam: string;

function seedUser(email: string): string {
  const id = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'Pat', 'user', 1)`,
  ).run(email).lastInsertRowid);
  return `access_token=${sessionToken({ userId: id, email, role: 'user' })}`;
}
const start = (body: object, who = pat) => request(app).post(MANY).set('Cookie', who).send(body);
const look = (path = '', who = pat) => request(app).get(MANY + path).set('Cookie', who);
const stop = (who = pat, key = KEY) => request(app).post(`${MANY}/${key}/stop`).set('Cookie', who);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(extractPrice).mockImplementation(() => new Promise((_, reject) => { loading.push(() => reject(new Error('over'))); }));
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  _resetGoesForTests();
  _resetStoreGapForTests();
  app = createApp();
  pat = seedUser('pat@example.test');
  sam = seedUser('sam@example.test');
});

afterEach(async () => {
  _resetGoesForTests();
  loading.splice(0).forEach(over => over());
  await new Promise(resolve => setTimeout(resolve, 5));
});

describe('several links', () => {
  it('needs a signed-in user', async () => {
    expect((await request(app).post(MANY).send({ key: KEY, links: LINKS })).status).toBe(401);
    expect((await request(app).get(MANY)).status).toBe(401);
  });

  it('the start answer lost and sent again: the same go, and nothing twice', async () => {
    const first = await start({ key: KEY, links: LINKS });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ key: KEY, ended: null });
    const again = await start({ key: KEY, links: LINKS });
    expect(again.status).toBe(200);
    expect(again.body.lines.map((l: { link: string }) => l.link)).toEqual(LINKS);
    expect(extractPrice).toHaveBeenCalledTimes(1);
  });

  it('two starts sent at the same moment: one goes, the other is told to wait', async () => {
    const both = await Promise.all([start({ key: KEY, links: LINKS }), start({ key: 'made-up-key-2', links: LINKS })]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(both.find(r => r.status === 409)!.body).toMatchObject({ code: 'running', error: expect.stringContaining('still being added') });
  });

  it("the same number with other links is refused; someone else's is not found", async () => {
    await start({ key: KEY, links: LINKS });
    const other = await start({ key: KEY, links: [LINKS[0]] });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('other_links');
    expect((await look(`/${KEY}`)).status).toBe(200);
    expect((await look(`/${KEY}`, sam)).status).toBe(404);
    expect((await stop(sam)).status).toBe(404);
    expect((await look('', sam)).body).toEqual({ go: null });
    expect((await look()).body.go.ended).toBeNull();
  });

  it('is shown to its user until stopped, and after', async () => {
    await start({ key: KEY, links: LINKS });
    expect((await look()).body.go.lines.map((l: { state: string }) => l.state)).toEqual(['reading', 'waiting']);
    expect((await stop()).status).toBe(200);
    expect((await stop(pat, 'made-up-key-9')).status).toBe(404);
  });

  it.each([
    ['no links', { key: KEY, links: ['  ', ''] }, 'Paste one link per line.'],
    ['no list', { key: KEY, links: 'https://shop.example' }, 'Paste one link per line.'],
    ['no number', { links: LINKS }, 'Paste one link per line.'],
    ['too many', { key: KEY, links: Array(LINKS_PER_GO + 1).fill(LINKS[0]) }, "That's 21 links. Paste at most 20 at a time."],
  ])('%s: refused, saying why', async (_what, body, error) => {
    const r = await start(body);
    expect([r.status, r.body.error]).toEqual([400, error]);
  });

  it('a paste that is far too large is refused before anything looks at it', async () => {
    const r = await start({ key: KEY, links: ['x'.repeat(200_000)] });
    expect(r.status).toBe(413);
    expect((await look()).body.go).toBeNull();
  });

  it('asking every two seconds from two tabs for ten minutes runs into no limit, here or on other pages', async () => {
    await start({ key: KEY, links: LINKS });
    const seen = new Set<number>();
    for (let i = 0; i < 600; i += 20) {
      for (const r of await Promise.all(Array.from({ length: 20 }, () => look(`/${KEY}`)))) seen.add(r.status);
    }
    expect([...seen]).toEqual([200]);
    expect((await request(app).get('/api/trackers').set('Cookie', pat)).status).toBe(200);
  });
});

describe('the preview of one link', () => {
  const preview = (url: string, who = pat) => request(app).post('/api/trackers/test-scrape').set('Cookie', who).send({ url });

  it('a fourth one waiting for the same user is refused, not one for somebody else', async () => {
    vi.mocked(extractPrice).mockResolvedValue({ price: 5, currency: 'USD', strategy: 'json-ld', finalUrl: LINKS[0], title: 'Kettle' });
    await preview(LINKS[0]);
    const waiting = [preview(LINKS[0]), preview(LINKS[0]), preview(LINKS[0])].map(p => p.then(r => r.status));
    await vi.waitFor(async () => {
      const r = await preview(LINKS[1]);
      expect([r.status, r.body.error]).toEqual([429, 'You already have a few links waiting to be read. Try again in a few seconds.']);
    }, { timeout: 2_000 });
    expect((await preview('https://other.example/p/chair', sam)).status).toBe(200);
    void Promise.all(waiting);
    _resetStoreGapForTests();
  });
});
