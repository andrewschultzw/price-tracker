import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { apiKeyMiddleware } from '../auth/apiKey.js';
import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { getSetting } from '../db/queries.js';
import settingsRoutes from './settings.js';

// Made-up users only: this repo is public.

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/settings', apiKeyMiddleware, authMiddleware, settingsRoutes);
  return app;
}

let userId: number;
let cookie: string;
beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('setter@example.test', 'h', 'S', 'user', 1)`,
  ).run().lastInsertRowid);
  cookie = `access_token=${sessionToken({ userId, email: 'setter@example.test', role: 'user' })}`;
});

const put = (body: Record<string, unknown>) =>
  request(makeApp()).put('/api/settings').set('Cookie', cookie).send(body);

describe('PUT /api/settings last_seen_release', () => {
  it.each(['v26.12.15', 'v26.12.15.2', 'v26.01.01.12', 'dev'])('stores %s, in plain text, and returns it', async v => {
    const res = await put({ last_seen_release: v });
    expect(res.status).toBe(200);
    expect(res.body.last_seen_release).toBe(v);
    const raw = getDb().prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'last_seen_release'").get(userId);
    expect(raw).toEqual({ value: v });
  });

  it.each([
    '', 'unknown', 'v26.12', 'v2026.12.15', '26.12.15', 'v26.12.15.', 'v26.12.15.x', 'V26.12.15',
    ' v26.12.15', 'v26.12.15\n', '<b>v26.12.15</b>', `v26.12.15.${'1'.repeat(12)}`,
  ])('refuses %j with a 400 and stores nothing', async v => {
    const res = await put({ last_seen_release: v });
    expect(res.status).toBe(400);
    expect(getSetting('last_seen_release', userId)).toBeUndefined();
  });

  it('a refused value leaves the stored one as it was', async () => {
    await put({ last_seen_release: 'v26.12.15' });
    expect((await put({ last_seen_release: 'nope' })).status).toBe(400);
    expect(getSetting('last_seen_release', userId)).toBe('v26.12.15');
  });
});
