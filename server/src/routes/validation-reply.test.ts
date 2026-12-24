import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { sessionToken } from '../auth/sessions.test-support.js';
import { authMiddleware } from '../auth/middleware.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import projectRoutes from './projects.js';
import { trackerPurchasesRouter } from './purchases.js';

/**
 * The two shapes the pages read a refused request in
 * (client/src/lib/error-text.ts): they show their own words for each field
 * the reply names, so the names must stay where they are.
 */
let cookie: string;
let trackerId: number;

function app(): express.Express {
  const a = express();
  a.use(express.json());
  a.use(cookieParser());
  a.use('/api/projects', authMiddleware, projectRoutes);
  a.use('/api/trackers', authMiddleware, trackerPurchasesRouter);
  return a;
}

const post = (path: string, body: string) =>
  request(app()).post(path).set('Cookie', cookie).set('Content-Type', 'application/json').send(body);

beforeEach(() => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  const userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('a@example.test', 'h', 'A', 'user', 1)`,
  ).run().lastInsertRowid);
  trackerId = Number(getDb().prepare(
    `INSERT INTO trackers (name, url, user_id) VALUES ('Made-up lamp', 'https://shop.example/lamp', ?)`,
  ).run(userId).lastInsertRowid);
  cookie = `access_token=${sessionToken({ userId, email: 'a@example.test', role: 'user' })}`;
});

describe('a refused request names each refused field', () => {
  it('under fieldErrors', async () => {
    const res = await post('/api/projects', JSON.stringify({ name: '', target_total: 0 }));
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.details.fieldErrors).sort()).toEqual(['name', 'target_total']);
    expect(res.body.details.formErrors).toEqual([]);
  });

  it('beside _errors, for purchases', async () => {
    const res = await post(`/api/trackers/${trackerId}/purchases`, JSON.stringify({ quantity: 0, purchased_at: 'soon' }));
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.details).sort()).toEqual(['_errors', 'purchased_at', 'quantity']);
    expect(res.body.details.quantity._errors).toHaveLength(1);
  });

  it('when a number is too big to be one', async () => {
    const res = await post('/api/projects', '{"name":"Made-up desk","target_total":1e999}');
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.details.fieldErrors)).toEqual(['target_total']);
  });
});
