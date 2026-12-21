import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import webPushRoutes from './web-push.js';
import { logger } from '../logger.js';

function makeApp(userId: number, userAgent = 'Mozilla/5.0 (Macintosh; ...) Chrome/120.0') {
  const app = express();
  app.use(express.json());
  app.use('/api/web-push', (req, _res, next) => {
    (req as { user?: { userId: number; role: string } }).user = { userId, role: 'user' };
    if (userAgent) req.headers['user-agent'] = userAgent;
    next();
  }, webPushRoutes);
  return app;
}

function seedUser(email = 't@x.com'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', 'T', 'user', 1)`
  ).run(email).lastInsertRowid);
}

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
});

describe('web push routes', () => {
  const validBody = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
    keys: { p256dh: 'P', auth: 'A' },
  };

  it('POST /subscribe creates a subscription with device_label from UA', async () => {
    const u = seedUser();
    const res = await request(makeApp(u, 'Mozilla/5.0 (Macintosh) Chrome/120.0'))
      .post('/api/web-push/subscribe').send(validBody);
    expect(res.status).toBe(201);
    expect(res.body.device_label).toBe('Mac · Chrome');
  });

  it('POST /subscribe accepts an explicit device_label override', async () => {
    const u = seedUser();
    const res = await request(makeApp(u))
      .post('/api/web-push/subscribe').send({ ...validBody, device_label: 'My Phone' });
    expect(res.status).toBe(201);
    expect(res.body.device_label).toBe('My Phone');
  });

  it('logs ids and host only, never the device label', async () => {
    const u = seedUser();
    const info = vi.spyOn(logger, 'info');
    try {
      const res = await request(makeApp(u))
        .post('/api/web-push/subscribe').send({ ...validBody, device_label: 'Made-up phone (for Dad)' });
      expect(res.status).toBe(201);
      const line = info.mock.calls.find(c => c[1] === 'web_push_subscribe')!;
      expect(Object.keys(line[0] as object).sort()).toEqual(['endpoint_host', 'subscription_id', 'user_id']);
      expect(JSON.stringify(info.mock.calls)).not.toContain('Dad');
    } finally {
      info.mockRestore();
    }
  });

  it('POST /subscribe rejects malformed body', async () => {
    const u = seedUser();
    const res = await request(makeApp(u))
      .post('/api/web-push/subscribe').send({ endpoint: 'not-a-url' });
    expect(res.status).toBe(400);
  });

  it.each([
    ['not https', 'abc://T0k3nS3cr3t/path'],
    ['a host that is not a plain name', 'https://T0k3n;S3cr3t.example.test/path'],
  ])('POST /subscribe refuses %s and logs nothing typed', async (_label, endpoint) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => {}) as never);
    try {
      const u = seedUser();
      const res = await request(makeApp(u)).post('/api/web-push/subscribe').send({ ...validBody, endpoint });
      expect(res.status).toBe(400);
      const refusal = warn.mock.calls.find(c => c[1] === 'web_push_subscribe_refused');
      expect(refusal?.[0]).toMatchObject({ endpoint_host: '' });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/T0k3n/);
    } finally {
      warn.mockRestore();
    }
  });

  it('POST /subscribe is UPSERT — same endpoint returns same id', async () => {
    const u = seedUser();
    const r1 = await request(makeApp(u)).post('/api/web-push/subscribe').send(validBody);
    const r2 = await request(makeApp(u)).post('/api/web-push/subscribe').send(validBody);
    expect(r1.body.id).toBe(r2.body.id);
  });

  it('GET /devices lists user subscriptions with keys redacted', async () => {
    const u = seedUser();
    await request(makeApp(u)).post('/api/web-push/subscribe').send(validBody);
    const res = await request(makeApp(u)).get('/api/web-push/devices');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toHaveProperty('device_label');
    expect(res.body[0]).not.toHaveProperty('p256dh_key');
    expect(res.body[0]).not.toHaveProperty('auth_key');
    expect(res.body[0]).not.toHaveProperty('endpoint');
  });

  it('GET /devices is user-scoped (cross-user isolation)', async () => {
    const u1 = seedUser('a@x.com');
    const u2 = seedUser('b@x.com');
    await request(makeApp(u1)).post('/api/web-push/subscribe').send(validBody);
    const res = await request(makeApp(u2)).get('/api/web-push/devices');
    expect(res.body).toEqual([]);
  });

  it('DELETE /subscriptions/:id removes the row', async () => {
    const u = seedUser();
    const create = await request(makeApp(u)).post('/api/web-push/subscribe').send(validBody);
    const del = await request(makeApp(u)).delete(`/api/web-push/subscriptions/${create.body.id}`);
    expect(del.status).toBe(204);
    const list = await request(makeApp(u)).get('/api/web-push/devices');
    expect(list.body).toEqual([]);
  });

  it("POST /subscribe with an endpoint stored for another user is 409, and A's device stays A's, unchanged", async () => {
    const a = seedUser('a@x.com');
    const b = seedUser('b@x.com');
    const first = await request(makeApp(a)).post('/api/web-push/subscribe').send({ ...validBody, device_label: 'A phone' });
    expect(first.status).toBe(201);
    const rowBefore = getDb().prepare('SELECT * FROM web_push_subscriptions').all();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

    const second = await request(makeApp(b)).post('/api/web-push/subscribe')
      .send({ ...validBody, keys: { p256dh: 'OTHER-P', auth: 'OTHER-A' }, device_label: 'B phone' });

    expect(second.status).toBe(409);
    expect(second.body).not.toHaveProperty('id');
    expect(getDb().prepare('SELECT * FROM web_push_subscriptions').all()).toEqual(rowBefore);
    expect((await request(makeApp(a)).get('/api/web-push/devices')).body)
      .toEqual([expect.objectContaining({ id: first.body.id, device_label: 'A phone' })]);
    expect((await request(makeApp(b)).get('/api/web-push/devices')).body).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ user_id: b, endpoint_host: 'fcm.googleapis.com' }, 'web_push_subscribe_refused_other_user');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('abc123');
    warn.mockRestore();
  });

  it('DELETE /subscriptions/:id of another user returns 404 (no existence leak)', async () => {
    const u1 = seedUser('a@x.com');
    const u2 = seedUser('b@x.com');
    const create = await request(makeApp(u1)).post('/api/web-push/subscribe').send(validBody);
    const del = await request(makeApp(u2)).delete(`/api/web-push/subscriptions/${create.body.id}`);
    expect(del.status).toBe(404);
  });
});
