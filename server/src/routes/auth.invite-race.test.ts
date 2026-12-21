import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

// Hashing is where a sign-up waits after checking its invite: hold every hash
// until both sign-ups have checked the code, so the race happens every run.
const gate = vi.hoisted(() => {
  let open: () => void = () => {};
  let waiting = 0;
  let wanted = Infinity;
  let opened = new Promise<void>(r => { open = r; });
  return {
    reset(n: number) { waiting = 0; wanted = n; opened = new Promise<void>(r => { open = r; }); },
    count: () => waiting,
    async pass(): Promise<void> {
      waiting += 1;
      if (waiting >= wanted) open();
      await opened;
    },
  };
});
vi.mock('../auth/passwords.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/passwords.js')>();
  return {
    ...actual,
    hashPassword: async (p: string) => { await gate.pass(); return actual.hashPassword(p); },
  };
});

import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createInviteCode, deleteInviteCode, getInviteByCode } from '../db/user-queries.js';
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

const register = (app: express.Express, email: string, code: string) => request(app).post('/api/auth/register').send({
  email, password: 'correct-horse-battery', display_name: 'Sam', invite_code: code,
});
const userEmails = () =>
  (getDb().prepare('SELECT email FROM users ORDER BY id').all() as { email: string }[]).map(u => u.email);

describe('one invite, two sign-ups at once', () => {
  it('only one gets an account; the other is told the code was used, and no user is left half-made', async () => {
    const invite = createInviteCode(inviter);
    const app = makeApp();
    gate.reset(2);

    const [a, b] = await Promise.all([
      register(app, 'first@example.test', invite.code),
      register(app, 'second@example.test', invite.code),
    ]);

    expect([a.status, b.status].sort()).toEqual([201, 400]);
    const refused = a.status === 400 ? a : b;
    expect(refused.body.error).toBe('Invite code has already been used');
    const winner = a.status === 201 ? 'first@example.test' : 'second@example.test';
    expect(userEmails()).toEqual(['inviter@example.test', winner]);
    const claimedBy = getDb().prepare('SELECT email FROM users WHERE id = ?').get(getInviteByCode(invite.code)!.used_by) as { email: string };
    expect(claimedBy.email).toBe(winner);
  });

  it('an invite revoked while the sign-up was under way makes no user', async () => {
    const invite = createInviteCode(inviter);
    gate.reset(2);
    const pending = register(makeApp(), 'late@example.test', invite.code).then(r => r);
    // The sign-up has checked its code and is hashing: revoke, then let it go on.
    await vi.waitFor(() => expect(gate.count()).toBe(1));
    expect(deleteInviteCode(invite.id)).toBe(true);
    await gate.pass();

    const res = await pending;
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid invite code');
    expect(userEmails()).toEqual(['inviter@example.test']);
  });

  it('a lone sign-up still claims its invite', async () => {
    const invite = createInviteCode(inviter);
    gate.reset(1);
    const res = await register(makeApp(), 'solo@example.test', invite.code);
    expect(res.status).toBe(201);
    expect(getInviteByCode(invite.code)!.used_by).toBe(res.body.id);
  });
});
