import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import pricesRoutes from './prices.js';

// GET /:id/prices: everything by default, thinned when the chart asks.
// Made-up data only.
const READINGS = 3000;
let userId: number;
let trackerId: number;

function app(as: number) {
  const a = express();
  a.use('/api/trackers', (req, _res, next) => {
    (req as { user?: { userId: number; role: string } }).user = { userId: as, role: 'user' };
    next();
  }, pricesRoutes);
  return a;
}

beforeEach(() => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  userId = Number(getDb().prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('dana@household.example','h','Dana')").run().lastInsertRowid);
  trackerId = Number(getDb().prepare("INSERT INTO trackers (name, url, user_id) VALUES ('Made-up kettle','https://shop.example/kettle',?)").run(userId).lastInsertRowid);
  const seller = getDb().prepare("INSERT INTO tracker_urls (tracker_id, url, position) VALUES (?, 'https://shop.example/kettle', 0)").run(trackerId).lastInsertRowid;
  // Twice a day, up to now; one dip about two years ago.
  const add = getDb().prepare("INSERT INTO price_history (tracker_id, tracker_url_id, price, scraped_at) VALUES (?, ?, ?, datetime('now', ?))");
  db.transaction(() => {
    for (let i = 0; i < READINGS; i++) add.run(trackerId, seller, i === 1500 ? 9 : 50, `-${(READINGS - i) * 12 - 1} hours`);
  })();
});

const prices = async (query: string, as = userId) => request(app(as)).get(`/api/trackers/${trackerId}/prices${query}`);

describe('GET /api/trackers/:id/prices', () => {
  it('sends every reading unless thinning is asked for', async () => {
    expect((await prices('')).body).toHaveLength(READINGS);
    expect((await prices('?range=365d')).body).toHaveLength(730);
  });

  it('thinned: a few hundred over the whole time, the dip among them', async () => {
    const { body } = await prices('?thin=1');
    expect(body.length).toBeLessThan(500);
    expect(body.some((r: { price: number }) => r.price === 9)).toBe(true);
    expect(body[0].seller_url).toBe('https://shop.example/kettle');
    const all = (await prices('')).body;
    expect(body[0]).toEqual(all[0]);
    expect(body.at(-1)).toEqual(all.at(-1));
  });

  it("says not found for someone else's tracker", async () => {
    expect((await prices('?thin=1', userId + 1)).status).toBe(404);
  });
});
