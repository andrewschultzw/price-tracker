import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { getAllSettings } from '../db/queries.js';
import { extractPrice } from '../scraper/extractor.js';
import { ADMIN_POLICY, EgressBlockedError, PUBLIC_ONLY } from '../net/egress.js';
import { appErrorHandler } from '../lib/http-errors.js';

/**
 * SSRF at the routes: a user may not save, test or scrape a private or
 * local address; the admin may. "That address isn't allowed." is all a
 * user is told.
 */

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../scheduler/cron.js', () => ({
  checkTracker: vi.fn().mockResolvedValue(undefined),
  enqueueSellerCheck: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../scraper/extractor.js', () => ({
  extractPrice: vi.fn().mockResolvedValue({ price: 1, currency: 'USD', strategy: 'stub', finalUrl: '' }),
}));

const NOT_ALLOWED = "That address isn't allowed.";
const PRIVATE_URLS = [
  'http://127.0.0.1/p',
  'http://10.0.0.8/p',
  'http://192.168.1.10/p',
  'http://169.254.169.254/latest/meta-data/',
  'http://[::1]/p',
  'http://[::ffff:192.168.1.1]/p',
];

// A LAN service (an ntfy server, say) the admin uses and users mustn't reach.
let lan: http.Server;
let lanPort = 0;
let lanHits = 0;
beforeAll(async () => {
  lan = http.createServer((req, res) => {
    lanHits++;
    req.resume();
    res.end('{}');
  });
  await new Promise<void>(r => lan.listen(0, '127.0.0.1', () => r()));
  lanPort = (lan.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(r => lan.close(() => r())));

async function makeApp(): Promise<express.Express> {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/trackers', authMiddleware, (await import('./trackers.js')).default);
  app.use('/api/settings', authMiddleware, (await import('./settings.js')).default);
  app.use('/api/web-push', authMiddleware, (await import('./web-push.js')).default);
  app.use(appErrorHandler);
  return app;
}

function seedUser(email: string, role: 'user' | 'admin'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'A', ?, 1)`,
  ).run(email, role).lastInsertRowid);
}

let app: express.Express;
let user = 0;
let admin = 0;
const cookie = (id: number) =>
  `access_token=${sessionToken({ userId: id, email: 'x@example.com', role: id === admin ? 'admin' : 'user' })}`;

beforeEach(async () => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  user = seedUser('u@example.com', 'user');
  admin = seedUser('a@example.com', 'admin');
  app = await makeApp();
  lanHits = 0;
  vi.mocked(extractPrice).mockClear();
});
afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

const trackerCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM trackers').get() as { n: number }).n;

describe('saving a store URL', () => {
  it.each(PRIVATE_URLS)('refuses a tracker at %s for a user, allows it for the admin', async url => {
    const refused = await request(app).post('/api/trackers').set('Cookie', cookie(user)).send({ name: 'T', url });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: NOT_ALLOWED });
    expect(trackerCount()).toBe(0);

    const ok = await request(app).post('/api/trackers').set('Cookie', cookie(admin)).send({ name: 'T', url });
    expect(ok.status).toBe(201);
  });

  it('refuses a non-http(s) URL for everyone', async () => {
    for (const id of [user, admin]) {
      const res = await request(app).post('/api/trackers').set('Cookie', cookie(id))
        .send({ name: 'T', url: 'file:///etc/passwd' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: NOT_ALLOWED });
    }
  });

  it('a public store URL saves as before', async () => {
    const res = await request(app).post('/api/trackers').set('Cookie', cookie(user))
      .send({ name: 'T', url: 'https://203.0.114.10/product' });
    expect(res.status).toBe(201);
  });

  it('refuses changing a tracker URL, or adding a seller, to a private address', async () => {
    const created = await request(app).post('/api/trackers').set('Cookie', cookie(user))
      .send({ name: 'T', url: 'https://203.0.114.10/product' });
    const id = created.body.id as number;

    // A tracker's link can't be changed by PUT at all (see trackers.test.ts).
    const put = await request(app).put(`/api/trackers/${id}`).set('Cookie', cookie(user)).send({ url: 'http://10.0.0.8/x' });
    expect(put.status).toBe(400);
    expect(put.body.code).toBe('url_not_editable');

    const add = await request(app).post(`/api/trackers/${id}/urls`).set('Cookie', cookie(user)).send({ url: 'http://[::1]/x' });
    expect(add.status).toBe(400);
    expect(add.body).toEqual({ error: NOT_ALLOWED });
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM tracker_urls WHERE tracker_id = ?').get(id) as { n: number }).n)
      .toBe(1);

    // A PUT without a url is untouched by the check.
    const rename = await request(app).put(`/api/trackers/${id}`).set('Cookie', cookie(user)).send({ name: 'New' });
    expect(rename.status).toBe(200);
  });
});

describe('test-scrape', () => {
  it("scrapes with the caller's policy", async () => {
    await request(app).post('/api/trackers/test-scrape').set('Cookie', cookie(user)).send({ url: 'https://203.0.114.10/p' });
    expect(vi.mocked(extractPrice)).toHaveBeenLastCalledWith('https://203.0.114.10/p', undefined, { condition: 'new', policy: PUBLIC_ONLY });
    await request(app).post('/api/trackers/test-scrape').set('Cookie', cookie(admin)).send({ url: 'http://192.168.1.10/p' });
    expect(vi.mocked(extractPrice)).toHaveBeenLastCalledWith('http://192.168.1.10/p', undefined, { condition: 'new', policy: ADMIN_POLICY });
  });

  it('says only "not allowed" when the scrape refuses the address', async () => {
    vi.mocked(extractPrice).mockRejectedValueOnce(new EgressBlockedError('10.0.0.8', '10.0.0.8', 'private'));
    const res = await request(app).post('/api/trackers/test-scrape').set('Cookie', cookie(user)).send({ url: 'http://10.0.0.8/' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: NOT_ALLOWED, kind: 'not_allowed' });
  });

  it('a non-string url is a 400, not a crash', async () => {
    const res = await request(app).post('/api/trackers/test-scrape').set('Cookie', cookie(user)).send({ url: { href: 'x' } });
    expect(res.status).toBe(400);
    expect(vi.mocked(extractPrice)).not.toHaveBeenCalled();
  });

  it('an internal error reads generically, with no detail', async () => {
    vi.mocked(extractPrice).mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'x')"));
    const res = await request(app).post('/api/trackers/test-scrape').set('Cookie', cookie(user)).send({ url: 'https://203.0.114.10/p' });
    expect(res.status).toBe(422);
    expect(res.body.kind).toBe('internal');
    expect(res.body.error).not.toMatch(/Cannot read|undefined/);
  });
});

describe('notification settings', () => {
  const lanNtfy = () => `http://127.0.0.1:${lanPort}/alerts`;

  it('refuses saving a LAN destination for a user and saves nothing from that request', async () => {
    const res = await request(app).put('/api/settings').set('Cookie', cookie(user))
      .send({ ntfy_cooldown_hours: '3', ntfy_url: lanNtfy() });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: NOT_ALLOWED });
    expect(getAllSettings(user).ntfy_url).toBeUndefined();
    expect(getAllSettings(user).ntfy_cooldown_hours).toBeUndefined();
  });

  it.each(['discord_webhook_url', 'generic_webhook_url'])('refuses a private %s for a user', async key => {
    const res = await request(app).put('/api/settings').set('Cookie', cookie(user)).send({ [key]: 'http://192.168.1.10/hook' });
    expect(res.status).toBe(400);
  });

  it('the admin keeps a LAN ntfy, and clearing a destination still works for a user', async () => {
    const res = await request(app).put('/api/settings').set('Cookie', cookie(admin)).send({ ntfy_url: lanNtfy() });
    expect(res.status).toBe(200);
    expect(getAllSettings(admin).ntfy_url).toBe(lanNtfy());
    const clear = await request(app).put('/api/settings').set('Cookie', cookie(user)).send({ ntfy_url: '' });
    expect(clear.status).toBe(200);
  });

  it.each([
    ['/api/settings/test-ntfy'],
    ['/api/settings/test-webhook'],
    ['/api/settings/test-generic-webhook'],
  ])('%s: a user is refused the LAN and it is never contacted; the admin reaches it', async route => {
    const refused = await request(app).post(route).set('Cookie', cookie(user)).send({ url: lanNtfy() });
    expect(refused.status).toBe(200);
    expect(refused.body).toEqual({ success: false, error: NOT_ALLOWED });
    expect(lanHits).toBe(0);

    const ok = await request(app).post(route).set('Cookie', cookie(admin)).send({ url: lanNtfy() });
    expect(ok.body.success).toBe(true);
    expect(lanHits).toBe(1);
  });

  it('a user is refused a public name that resolves to the LAN', async () => {
    const res = await request(app).post('/api/settings/test-generic-webhook').set('Cookie', cookie(user))
      .send({ url: `http://localhost:${lanPort}/hook` });
    expect(res.body).toEqual({ success: false, error: NOT_ALLOWED });
    expect(lanHits).toBe(0);
  });
});

describe('web push subscribe', () => {
  const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } });

  it('refuses a private push endpoint for a user, allows it for the admin', async () => {
    const refused = await request(app).post('/api/web-push/subscribe').set('Cookie', cookie(user))
      .send(sub('https://192.168.1.10/push/1'));
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: NOT_ALLOWED });

    const ok = await request(app).post('/api/web-push/subscribe').set('Cookie', cookie(admin))
      .send(sub('https://192.168.1.10/push/1'));
    expect(ok.status).toBe(201);
  });

  it("refuses a host that web-push's URL parser would read differently", async () => {
    for (const endpoint of ['https://127.0.0.1;.evil.example/p', 'https://127.0.0.1{x}.evil.example/p']) {
      const res = await request(app).post('/api/web-push/subscribe').set('Cookie', cookie(admin)).send(sub(endpoint));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: NOT_ALLOWED });
    }
  });

  it('refuses a non-https endpoint', async () => {
    const res = await request(app).post('/api/web-push/subscribe').set('Cookie', cookie(admin))
      .send(sub('http://push.example.test/1'));
    expect(res.status).toBe(400);
  });
});
