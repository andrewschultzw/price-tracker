import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { apiKeyMiddleware } from '../auth/apiKey.js';
import { authMiddleware } from '../auth/middleware.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { recordRelease, _setCurrentReleaseForTests } from '../release/releases.js';
import releaseRoutes from './releases.js';

// Made-up users and notes only: this repo is public.

/** The same chain as index.ts. */
function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/releases', apiKeyMiddleware, authMiddleware, releaseRoutes);
  return app;
}

let cookie: string;
beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  const userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('reader@example.test', 'h', 'R', 'user', 1)`,
  ).run().lastInsertRowid);
  cookie = `access_token=${sessionToken({ userId, email: 'reader@example.test', role: 'user' })}`;
  _setCurrentReleaseForTests({ version: 'dev', sha: null });
});

describe('GET /api/releases/latest', () => {
  it("returns the served release's version and notes, as plain strings", async () => {
    const notes = ['Links in alerts are now clickable.', 'A note with <b>x</b> stays text.'];
    const r = recordRelease({ sha: 'a'.repeat(40), prev_sha: null, feedback_ids: [], notes }, Date.parse('2026-12-15T18:00:00Z'));
    _setCurrentReleaseForTests({ version: r.version, sha: r.sha });
    const res = await request(makeApp()).get('/api/releases/latest').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ version: 'v26.12.15', notes });
  });

  it('"dev" and "unknown" have no notes', async () => {
    for (const version of ['dev', 'unknown']) {
      _setCurrentReleaseForTests({ version, sha: null });
      const res = await request(makeApp()).get('/api/releases/latest').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ version, notes: [] });
    }
  });

  it('401 when signed out', async () => {
    const res = await request(makeApp()).get('/api/releases/latest');
    expect(res.status).toBe(401);
  });
});
