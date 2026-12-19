import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createInviteCode, getUserById } from '../db/user-queries.js';
import { setSetting, getSetting } from '../db/queries.js';
import { _setCurrentReleaseForTests } from '../release/releases.js';
import authRoutes, { generateSetupToken } from './auth.js';
import { appErrorHandler } from '../lib/http-errors.js';
import { hashPassword } from '../auth/passwords.js';
import { logger } from '../logger.js';

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  return app;
}

function seedUser(email: string, displayName: string = 'Test User'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active)
     VALUES (?, 'h', ?, 'user', 1)`,
  ).run(email, displayName).lastInsertRowid);
}

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
});

describe('GET /api/auth/invite-info/:code', () => {
  it('returns 404 for unknown code', async () => {
    const res = await request(makeApp())
      .get('/api/auth/invite-info/unknown-code');
    expect(res.status).toBe(404);
    expect(res.body.valid).toBe(false);
    expect(res.body.reason).toBe('not_found');
  });

  it('returns 409 for already-used code', async () => {
    const inviter = seedUser('inviter@example.com', 'Alice');
    const invite = createInviteCode(inviter);
    // Mark it as used
    const redeemer = seedUser('redeemer@example.com', 'Bob');
    getDb().prepare('UPDATE invite_codes SET used_by = ? WHERE code = ?')
      .run(redeemer, invite.code);

    const res = await request(makeApp())
      .get(`/api/auth/invite-info/${invite.code}`);
    expect(res.status).toBe(409);
    expect(res.body.valid).toBe(false);
    expect(res.body.reason).toBe('already_used');
  });

  it('returns 410 for expired code', async () => {
    const inviter = seedUser('inviter@example.com', 'Alice');
    // Create an expired invite (expiresAt in the past, without the Z suffix for DB storage)
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().replace('Z', '');
    const invite = createInviteCode(inviter, yesterday);

    const res = await request(makeApp())
      .get(`/api/auth/invite-info/${invite.code}`);
    expect(res.status).toBe(410);
    expect(res.body.valid).toBe(false);
    expect(res.body.reason).toBe('expired');
  });

  it('returns valid=true with inviter_name when share_display_name is true', async () => {
    const inviter = seedUser('inviter@example.com', 'Alice');
    setSetting('share_display_name', 'true', inviter);
    const invite = createInviteCode(inviter);

    const res = await request(makeApp())
      .get(`/api/auth/invite-info/${invite.code}`);
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.inviter_name).toBe('Alice');
  });

  it('returns valid=true with inviter_name=null when share_display_name is not true', async () => {
    const inviter = seedUser('inviter@example.com', 'Alice');
    setSetting('share_display_name', 'false', inviter);
    const invite = createInviteCode(inviter);

    const res = await request(makeApp())
      .get(`/api/auth/invite-info/${invite.code}`);
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.inviter_name).toBeNull();
  });

  it('returns valid=true with inviter_name=null when share_display_name is not set', async () => {
    const inviter = seedUser('inviter@example.com', 'Alice');
    // Don't set share_display_name
    const invite = createInviteCode(inviter);

    const res = await request(makeApp())
      .get(`/api/auth/invite-info/${invite.code}`);
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.inviter_name).toBeNull();
  });
});

describe('POST /api/auth/register: last_seen_release', () => {
  // New users start on the release they joined, so the What's new card never
  // shows them notes from before. Both ways in: first-user setup, and invite.
  afterEach(() => _setCurrentReleaseForTests({ version: 'dev', sha: null }));

  it('the first user (setup) gets the current version', async () => {
    _setCurrentReleaseForTests({ version: 'v26.12.15.2', sha: 'a'.repeat(40) });
    const res = await request(makeApp()).post('/api/auth/register').send({
      email: 'first@example.test', password: 'correct-horse-1', display_name: 'First', setup_token: generateSetupToken(),
    });
    expect(res.status).toBe(201);
    expect(getSetting('last_seen_release', res.body.id)).toBe('v26.12.15.2');
  });

  it('an invited user gets the current version', async () => {
    const inviter = seedUser('inviter@example.com', 'Alice');
    const invite = createInviteCode(inviter);
    _setCurrentReleaseForTests({ version: 'v26.12.15', sha: 'b'.repeat(40) });
    const res = await request(makeApp()).post('/api/auth/register').send({
      email: 'invited@example.test', password: 'correct-horse-2', display_name: 'Invited', invite_code: invite.code,
    });
    expect(res.status).toBe(201);
    expect(getSetting('last_seen_release', res.body.id)).toBe('v26.12.15');
    // Only the new user: the inviter's settings are untouched.
    expect(getSetting('last_seen_release', inviter)).toBeUndefined();
  });

  it('on a dev build the value is "dev"', async () => {
    const res = await request(makeApp()).post('/api/auth/register').send({
      email: 'dev@example.test', password: 'correct-horse-3', display_name: 'Dev', setup_token: generateSetupToken(),
    });
    expect(res.status).toBe(201);
    expect(getSetting('last_seen_release', res.body.id)).toBe('dev');
  });

  const insertRelease = (version: string, sha: string, deployedAt: string) => getDb().prepare(
    `INSERT INTO releases (version, sha, prev_sha, notes, feedback_ids, deployed_at) VALUES (?, ?, NULL, '[]', '[]', ?)`,
  ).run(version, sha.repeat(40), deployedAt);

  it('when this build is "unknown", the newest recorded release instead', async () => {
    // Inserted out of order: the newest by deployed_at wins, not the last row.
    insertRelease('v26.12.15.2', 'c', '2026-12-15T20:00:00.000Z');
    insertRelease('v26.12.14', 'd', '2026-12-14T18:00:00.000Z');
    _setCurrentReleaseForTests({ version: 'unknown', sha: null });
    const res = await request(makeApp()).post('/api/auth/register').send({
      email: 'late@example.test', password: 'correct-horse-4', display_name: 'Late', setup_token: generateSetupToken(),
    });
    expect(res.status).toBe(201);
    expect(getSetting('last_seen_release', res.body.id)).toBe('v26.12.15.2');
  });

  it('when this build is "unknown" and no release was ever recorded, "unknown"', async () => {
    _setCurrentReleaseForTests({ version: 'unknown', sha: null });
    const res = await request(makeApp()).post('/api/auth/register').send({
      email: 'early@example.test', password: 'correct-horse-5', display_name: 'Early', setup_token: generateSetupToken(),
    });
    expect(res.status).toBe(201);
    expect(getSetting('last_seen_release', res.body.id)).toBe('unknown');
  });

  it('a dev build stores "dev" even when releases are recorded', async () => {
    insertRelease('v26.12.15', 'e', '2026-12-15T18:00:00.000Z');
    const res = await request(makeApp()).post('/api/auth/register').send({
      email: 'local@example.test', password: 'correct-horse-6', display_name: 'Local', setup_token: generateSetupToken(),
    });
    expect(res.status).toBe(201);
    expect(getSetting('last_seen_release', res.body.id)).toBe('dev');
  });
});

describe('a fault after the password hash: a 500 from the error handler, not a crash', () => {
  function wiredApp(): express.Express {
    const app = makeApp();
    app.use(appErrorHandler);
    return app;
  }
  // Storing the session's refresh token is the first write after the await.
  const refuseSessions = () => getDb().exec(
    `CREATE TRIGGER refuse_session BEFORE INSERT ON refresh_tokens BEGIN SELECT RAISE(ABORT, 'refused for the test'); END`,
  );
  afterEach(() => vi.restoreAllMocks());

  it('register', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation((() => {}) as never);
    const invite = createInviteCode(seedUser('inviter@example.test'));
    refuseSessions();
    const res = await request(wiredApp()).post('/api/auth/register').send({
      email: 'new@example.test', password: 'correct-horse-7', display_name: 'New', invite_code: invite.code,
    });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong. Please try again.' });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ path: '/api/auth/register' }), 'Request failed');
  });

  it('login', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation((() => {}) as never);
    getDb().prepare(
      `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, ?, 'Pat', 'user', 1)`,
    ).run('pat@example.test', await hashPassword('correct-horse-8'));
    refuseSessions();
    const res = await request(wiredApp()).post('/api/auth/login').send({ email: 'pat@example.test', password: 'correct-horse-8' });
    expect(res.status).toBe(500);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ path: '/api/auth/login' }), 'Request failed');
  });
});
