import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware, adminMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import adminRoutes from './admin.js';

// All values are made up.
const DAY = 24 * 60 * 60 * 1000;

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/admin', authMiddleware, adminMiddleware, adminRoutes);
  return app;
}

// The role comes from the users row (authMiddleware), so each role signs in
// as a real user of that role.
function cookie(role: 'admin' | 'user'): string {
  const email = role === 'admin' ? 'a@example.com' : 'u@example.com';
  const { id } = getDb().prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
  return `access_token=${sessionToken({ userId: id, email, role })}`;
}

function pause(host: string, untilMs: number, step: number): void {
  getDb().prepare(
    'INSERT INTO browser_box_hosts (host, paused_until_ms, deny_step, last_ping_day) VALUES (?, ?, ?, NULL)',
  ).run(host, untilMs, step);
}

function hostRow(host: string) {
  return getDb().prepare('SELECT paused_until_ms, deny_step FROM browser_box_hosts WHERE host = ?').get(host) as
    { paused_until_ms: number; deny_step: number };
}

beforeEach(() => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  const add = getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', 'X', ?, 1)`,
  );
  add.run('a@example.com', 'admin');
  add.run('u@example.com', 'user');
});

afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('admin: paused patient-browser stores', () => {
  it('lists the paused stores with when they resume', async () => {
    const until = Date.now() + DAY;
    pause('store.example', until, 1);
    pause('old.example', Date.now() - DAY, 2); // pause over: not listed
    const res = await request(makeApp()).get('/api/admin/browser-box/paused').set('Cookie', cookie('admin'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      paused_hosts: [{ host: 'store.example', until: new Date(until).toISOString(), deny_step: 1 }],
    });
  });

  it('resumes a paused store now and keeps its backoff step', async () => {
    pause('store.example', Date.now() + DAY, 2);
    const res = await request(makeApp())
      .post('/api/admin/browser-box/hosts/store.example/resume')
      .set('Cookie', cookie('admin'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(hostRow('store.example')).toEqual({ paused_until_ms: 0, deny_step: 2 });
  });

  it('404 for a store that is not paused; 400 for something that is not a host name', async () => {
    const app = makeApp();
    const notPaused = await request(app).post('/api/admin/browser-box/hosts/store.example/resume').set('Cookie', cookie('admin'));
    expect(notPaused.status).toBe(404);
    const bad = await request(app).post('/api/admin/browser-box/hosts/store.example%3A443/resume').set('Cookie', cookie('admin'));
    expect(bad.status).toBe(400);
  });

  it('is admin-only', async () => {
    pause('store.example', Date.now() + DAY, 1);
    const app = makeApp();
    const list = await request(app).get('/api/admin/browser-box/paused').set('Cookie', cookie('user'));
    expect(list.status).toBe(403);
    const resume = await request(app).post('/api/admin/browser-box/hosts/store.example/resume').set('Cookie', cookie('user'));
    expect(resume.status).toBe(403);
    expect(hostRow('store.example').paused_until_ms).toBeGreaterThan(Date.now());
  });
});
