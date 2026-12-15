import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createInviteCode } from '../db/user-queries.js';
import authRoutes from './auth.js';

// Made-up users only: this repo is public.

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  return app;
}

let inviter: number;

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  inviter = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('inviter@example.test', 'h', 'Pat', 'user', 1)`,
  ).run().lastInsertRowid);
});

const hourAgo = () => new Date(Date.now() - 3_600_000);
const inAnHour = () => new Date(Date.now() + 3_600_000);
const register = (code: string) => request(makeApp()).post('/api/auth/register').send({
  email: 'newcomer@example.test', password: 'correct-horse-battery', display_name: 'Sam', invite_code: code,
});

// Any signed-in user can set expires_at through POST /api/invites; the UI
// never does, so these shapes come from direct API calls.
const pastShapes: Array<[string, () => string]> = [
  ['an ISO date with "Z"', () => hourAgo().toISOString()],
  ['the default shape (ISO without "Z")', () => hourAgo().toISOString().replace('Z', '')],
  ['a bare date', () => '2000-01-01'],
  ['an unreadable value', () => 'next week'],
];

describe('invite expiry', () => {
  it.each(pastShapes)('an invite that expired, set as %s, is refused by invite-info', async (_label, at) => {
    const invite = createInviteCode(inviter, at());
    const res = await request(makeApp()).get(`/api/auth/invite-info/${invite.code}`);
    expect(res.status).toBe(410);
    expect(res.body.reason).toBe('expired');
  });

  it.each(pastShapes)('an invite that expired, set as %s, cannot be used to register', async (_label, at) => {
    const invite = createInviteCode(inviter, at());
    const res = await register(invite.code);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invite code has expired');
  });

  it.each([
    ['an ISO date with "Z"', () => inAnHour().toISOString()],
    ['the default shape', () => inAnHour().toISOString().replace('Z', '')],
    ['the default (no expiry given)', () => undefined],
  ])('a live invite, set as %s, still works', async (_label, at) => {
    const invite = createInviteCode(inviter, at());
    expect((await request(makeApp()).get(`/api/auth/invite-info/${invite.code}`)).status).toBe(200);
    expect((await register(invite.code)).status).toBe(201);
  });
});
