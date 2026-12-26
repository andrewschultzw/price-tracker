import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// A store's turn that is never given, although it looks free: the runner
// tries again at once. After TRIES it is given, so that the test always ends.
const TRIES = 5000;
const turn = vi.hoisted(() => ({ asked: 0 }));
vi.mock('../scraper/store-gap.js', async original => ({
  ...await original<typeof import('../scraper/store-gap.js')>(),
  takeLineTurn: async () => ++turn.asked >= TRIES,
}));
vi.mock('../scraper/extractor.js', () => ({ extractPrice: vi.fn().mockRejectedValue(new Error('made up')) }));

import { _setDbForTesting } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { _resetGoesForTests, currentGo, startGo, stopGo } from './goes.js';

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  _setDbForTesting(db);
  initializeSchema();
  _resetGoesForTests();
});
afterEach(() => { _resetGoesForTests(); });

it('a link that gets nowhere leaves the rest of the server its turn', async () => {
  const pat = Number(db.prepare(
    "INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('pat@example.test', 'h', 'Pat', 'user', 1)",
  ).run().lastInsertRowid);
  const other = new Promise<number>(resolve => setTimeout(() => resolve(turn.asked), 5));
  startGo(pat, 'key-00001', ['https://kettle.example/p/kettle']);
  const askedByThen = await other;
  expect(askedByThen).toBeGreaterThan(0);
  expect(askedByThen).toBeLessThan(TRIES);
  // And it can still be stopped.
  stopGo(pat, 'key-00001');
  expect(currentGo(pat)!.ended).toBe('stopped');
});
