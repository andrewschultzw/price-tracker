import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

vi.mock('../notifications/ntfy.js', () => ({
  sendNtfyDigest: vi.fn(async () => true),
}));

import { sendNtfyDigest } from '../notifications/ntfy.js';
import { ADMIN_POLICY, currentEgressPolicy } from '../net/egress.js';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { setSetting } from '../db/queries.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { apiKeyMiddleware } from '../auth/apiKey.js';
import { authMiddleware, adminMiddleware } from '../auth/middleware.js';
import { signAccessToken } from '../auth/tokens.js';
import { _setUploadsDirForTests } from '../feedback/storage.js';
import { MAX_PUSHES_PER_HOUR, _resetAdminPushCountsForTests, notifyAdminsOfFeedback } from '../feedback/notify-admins.js';
import { createFeedback } from '../feedback/queries.js';
import { recordRelease, _setCurrentReleaseForTests } from '../release/releases.js';
import { mountFeedback } from './feedback.js';
import { mountAdminFeedback } from './admin-feedback.js';
import { appErrorHandler } from '../lib/http-errors.js';
import { logger } from '../logger.js';
import { config, resolvePublicUrl } from '../config.js';

// Made-up users and text only: this repo is public.

const push = vi.mocked(sendNtfyDigest);

function seedUser(email: string, role: 'user' | 'admin' = 'user', displayName = 'Pat'): number {
  return Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES (?, 'h', ?, ?, 1)`,
  ).run(email, displayName, role).lastInsertRowid);
}

function cookie(userId: number, role: 'user' | 'admin' = 'user'): string {
  return `access_token=${signAccessToken({ userId, email: 'someone@example.test', role })}`;
}

/** The same order as index.ts: user feedback, the app-wide parsers, the cookie-only inbox, then the general admin mount (API keys allowed), then the app's error handler last. */
function makeApp(): express.Express {
  const app = express();
  mountFeedback(app);
  app.use(express.json());
  app.use(cookieParser());
  mountAdminFeedback(app);
  app.use('/api/admin', apiKeyMiddleware, authMiddleware, adminMiddleware, (_req, res) => { res.json({ general: true }); });
  app.use(appErrorHandler);
  return app;
}

let uploads: string;
let app: express.Express;
let alice: number;
let admin: number;

function seedFeedback(userId = alice, message = 'The chart is cut off on small screens.'): number {
  return createFeedback({ userId, message, links: [], page_path: '/trackers/1', attachments: [] });
}

const asAdmin = () => cookie(admin, 'admin');
const setStatus = (id: number, body: object, who = asAdmin()) =>
  request(app).post(`/api/admin/feedback/${id}/status`).set('Cookie', who).send(body);
const events = (id: number) =>
  getDb().prepare('SELECT actor, actor_ref, from_status, to_status FROM feedback_events WHERE feedback_id = ? ORDER BY id').all(id);

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  uploads = mkdtempSync(join(tmpdir(), 'feedback-admin-test-'));
  _setUploadsDirForTests(uploads);
  _resetAdminPushCountsForTests();
  push.mockClear();
  push.mockResolvedValue(true);
  app = makeApp();
  alice = seedUser('alice@example.test', 'user', 'Alice Example');
  admin = seedUser('admin@example.test', 'admin', 'Admin Example');
});

afterEach(() => {
  _setCurrentReleaseForTests({ version: 'dev', sha: null });
  vi.useRealTimers();
  rmSync(uploads, { recursive: true, force: true });
});

describe('admin feedback access', () => {
  it.each([
    ['list', (c?: string) => request(app).get('/api/admin/feedback').set('Cookie', c ?? '')],
    ['detail', (c?: string) => request(app).get('/api/admin/feedback/1').set('Cookie', c ?? '')],
    ['status', (c?: string) => request(app).post('/api/admin/feedback/1/status').set('Cookie', c ?? '').send({ status: 'approved' })],
  ])('%s: anonymous gets 401, a normal user 403', async (_n, call) => {
    seedFeedback();
    expect((await call()).status).toBe(401);
    expect((await call(cookie(alice))).status).toBe(403);
  });

  it('refuses API tokens, including the shared key that acts as the admin', async () => {
    const id = seedFeedback();
    process.env.PRICE_TRACKER_API_KEY = 'made-up-shared-key-for-tests';
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(admin);
    try {
      // The key works on the general admin mount...
      const general = await request(app).get('/api/admin/other').set('X-API-Key', 'made-up-shared-key-for-tests');
      expect(general.status).toBe(200);
      // ...but not on the feedback inbox, even with a valid admin cookie (which is what
      // reaches cookieOnly: without one, authMiddleware's own 401 would pass this test).
      const list = await request(app).get('/api/admin/feedback')
        .set('Cookie', asAdmin()).set('X-API-Key', 'made-up-shared-key-for-tests');
      expect(list.status).toBe(401);
      const move = await request(app).post(`/api/admin/feedback/${id}/status`)
        .set('Cookie', asAdmin()).set('X-API-Key', 'made-up-shared-key-for-tests').send({ status: 'approved' });
      expect(move.status).toBe(401);
      // The same cookie alone is fine.
      expect((await request(app).get('/api/admin/feedback').set('Cookie', asAdmin())).status).toBe(200);
      expect(events(id)).toHaveLength(1);
    } finally {
      delete process.env.PRICE_TRACKER_API_KEY;
      delete process.env.PRICE_TRACKER_API_KEY_USER_ID;
    }
  });
});

describe('admin feedback is cookie-only whatever the mount order', () => {
  it('refuses a request an earlier middleware already signed in as the admin', async () => {
    const early = express();
    early.use((req, _res, next) => { req.user = { userId: admin, email: 'admin@example.test', role: 'admin' }; next(); });
    early.use(express.json());
    mountAdminFeedback(early);
    seedFeedback();
    expect((await request(early).get('/api/admin/feedback')).status).toBe(401);
    expect((await request(early).get('/api/admin/feedback').set('Cookie', asAdmin())).status).toBe(401);
    expect((await request(early).post('/api/admin/feedback/1/status').send({ status: 'approved' })).status).toBe(401);
    expect(events(1)).toHaveLength(1);
  });

  it('refuses any request carrying an x-api-key header, even with a valid admin cookie', async () => {
    const id = seedFeedback();
    const get = await request(app).get('/api/admin/feedback').set('Cookie', asAdmin()).set('X-API-Key', 'anything');
    expect(get.status).toBe(401);
    const post = await request(app).post(`/api/admin/feedback/${id}/status`)
      .set('Cookie', asAdmin()).set('X-API-Key', 'anything').send({ status: 'approved' });
    expect(post.status).toBe(401);
    expect(events(id)).toHaveLength(1);
  });
});

describe('GET /api/admin/feedback', () => {
  it('lists newest first with counts, previews and the submitter, and filters by status', async () => {
    const a = seedFeedback(alice, 'First  message\nwith lines');
    const b = seedFeedback(alice, 'x'.repeat(300));
    await setStatus(a, { status: 'approved' });

    const res = await request(app).get('/api/admin/feedback').set('Cookie', asAdmin());
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ submitted: 1, approved: 1, in_progress: 0, not_planned: 0, fixed: 0 });
    expect(res.body.total).toBe(2);
    expect(res.body.items.map((i: { id: number }) => i.id)).toEqual([b, a]);
    expect(res.body.items[0].preview.length).toBeLessThan(150);
    expect(res.body.items[1]).toMatchObject({
      status: 'approved', preview: 'First message with lines', page_path: '/trackers/1', submitter: 'Alice Example',
    });
    expect(res.body.items[0]).not.toHaveProperty('message');

    const only = await request(app).get('/api/admin/feedback?status=submitted&limit=1').set('Cookie', asAdmin());
    expect(only.body.items.map((i: { id: number }) => i.id)).toEqual([b]);
    expect(only.body.total).toBe(1);
    expect(only.body.counts.approved).toBe(1); // counts ignore the filter

    const paged = await request(app).get('/api/admin/feedback?limit=1&offset=1').set('Cookie', asAdmin());
    expect(paged.body.items.map((i: { id: number }) => i.id)).toEqual([a]);
  });

  it.each(['status=bogus', 'limit=0', 'limit=101', 'offset=-1', 'limit=abc'])('refuses ?%s with 400', async q => {
    const res = await request(app).get(`/api/admin/feedback?${q}`).set('Cookie', asAdmin());
    expect(res.status).toBe(400);
  });

  it('returns an empty list when there is no feedback', async () => {
    const res = await request(app).get('/api/admin/feedback').set('Cookie', asAdmin());
    expect(res.body).toEqual({
      counts: { submitted: 0, approved: 0, in_progress: 0, not_planned: 0, fixed: 0 }, total: 0, items: [],
    });
  });
});

describe('GET /api/admin/feedback/:id', () => {
  it('returns the full item with screenshots, events and the allowed moves', async () => {
    const id = seedFeedback();
    getDb().prepare(
      `INSERT INTO feedback_attachments (feedback_id, file_id, mime, bytes, width, height, created_at)
       VALUES (?, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'image/webp', 10, 64, 48, ?)`,
    ).run(id, new Date().toISOString());
    const res = await request(app).get(`/api/admin/feedback/${id}`).set('Cookie', asAdmin());
    expect(res.status).toBe(200);
    expect(res.body.feedback).toMatchObject({
      id, message: 'The chart is cut off on small screens.', status: 'submitted', submitter: 'Alice Example',
      attachments: [{ file_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', width: 64, height: 48 }],
      events: [{ actor: 'user', from_status: null, to_status: 'submitted' }],
      allowed: ['approved', 'not_planned'],
    });
  });

  it('404s for an unknown or malformed id', async () => {
    expect((await request(app).get('/api/admin/feedback/999').set('Cookie', asAdmin())).status).toBe(404);
    expect((await request(app).get('/api/admin/feedback/abc').set('Cookie', asAdmin())).status).toBe(404);
  });

  it('returns hostile text as inert JSON data, unchanged', async () => {
    const text = '<script>alert(1)</script> <img src=x onerror=alert(1)> javascript:alert(1)';
    const id = createFeedback({ userId: alice, message: text, links: [], page_path: null, attachments: [] });
    const res = await request(app).get(`/api/admin/feedback/${id}`).set('Cookie', asAdmin());
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.feedback.message).toBe(text);
    const list = await request(app).get('/api/admin/feedback').set('Cookie', asAdmin());
    expect(list.headers['content-type']).toMatch(/application\/json/);
    expect(list.body.items[0].preview).toBe(text);
  });
});

describe('POST /api/admin/feedback/:id/status', () => {
  it.each([
    ['submitted', 'approved'],
    ['submitted', 'not_planned'],
    ['approved', 'not_planned'],
    ['not_planned', 'approved'],
    ['approved', 'in_progress'],
    ['in_progress', 'approved'],
    ['in_progress', 'not_planned'],
    ['approved', 'fixed'],
    ['in_progress', 'fixed'],
  ])('%s -> %s is allowed and writes an admin event', async (from, to) => {
    const id = seedFeedback();
    getDb().prepare('UPDATE feedback SET status = ? WHERE id = ?').run(from, id);
    const res = await setStatus(id, { status: to });
    expect(res.status).toBe(200);
    expect(res.body.feedback.status).toBe(to);
    expect(events(id).at(-1)).toEqual({ actor: 'admin', actor_ref: String(admin), from_status: from, to_status: to });
    expect(events(id)).toHaveLength(2);
  });

  it.each([
    ['submitted', 'fixed'],
    ['not_planned', 'fixed'],
    ['approved', 'submitted'],
    ['not_planned', 'submitted'],
    ['submitted', 'in_progress'],
    ['not_planned', 'in_progress'],
    ['submitted', 'submitted'],
    ['approved', 'approved'],
    ['fixed', 'approved'],
    ['fixed', 'not_planned'],
    ['fixed', 'fixed'],
  ])('%s -> %s is a 409 with the allowed moves, no change and no event', async (from, to) => {
    const id = seedFeedback();
    getDb().prepare('UPDATE feedback SET status = ?, admin_note = ? WHERE id = ?').run(from, 'old note', id);
    const before = events(id);
    const res = await setStatus(id, { status: to, note: 'new note' });
    expect(res.status).toBe(409);
    expect(typeof res.body.error).toBe('string');
    expect(Array.isArray(res.body.allowed)).toBe(true);
    expect(res.body.allowed).not.toContain(to);
    expect(res.body.allowed).not.toContain('submitted');
    const row = getDb().prepare('SELECT status, admin_note, fixed_in FROM feedback WHERE id = ?').get(id);
    expect(row).toEqual({ status: from, admin_note: 'old note', fixed_in: null });
    expect(events(id)).toEqual(before);
  });

  describe('marking fixed by hand', () => {
    const row = (id: number) => getDb().prepare('SELECT status, fixed_in, admin_note FROM feedback WHERE id = ?').get(id);
    const approved = () => {
      const id = seedFeedback();
      getDb().prepare("UPDATE feedback SET status = 'approved' WHERE id = ?").run(id);
      return id;
    };

    it('stores the version being served as fixed_in, with the note, and the sender sees it', async () => {
      _setCurrentReleaseForTests({ version: 'v26.12.15.2', sha: 'a'.repeat(40) });
      const id = approved();
      const res = await setStatus(id, { status: 'fixed', note: 'Shipped with the chart fix.' });
      expect(res.status).toBe(200);
      expect(res.body.feedback).toMatchObject({ status: 'fixed', fixed_in: 'v26.12.15.2', allowed: [] });
      expect(row(id)).toEqual({ status: 'fixed', fixed_in: 'v26.12.15.2', admin_note: 'Shipped with the chart fix.' });
      expect(events(id).at(-1)).toEqual({ actor: 'admin', actor_ref: String(admin), from_status: 'approved', to_status: 'fixed' });
      const mine = await request(app).get('/api/feedback').set('Cookie', cookie(alice));
      expect(mine.body.feedback[0]).toMatchObject({ id, status: 'fixed', fixed_in: 'v26.12.15.2' });
    });

    it('uses the newest recorded release when this build reads "unknown"', async () => {
      recordRelease({ sha: 'b'.repeat(40), prev_sha: null, feedback_ids: [], notes: [] }, Date.UTC(2026, 11, 10, 18));
      recordRelease({ sha: 'c'.repeat(40), prev_sha: 'b'.repeat(40), feedback_ids: [], notes: [] }, Date.UTC(2026, 11, 12, 18));
      _setCurrentReleaseForTests({ version: 'unknown', sha: null });
      const id = approved();
      expect((await setStatus(id, { status: 'fixed' })).status).toBe(200);
      expect(row(id)).toMatchObject({ status: 'fixed', fixed_in: 'v26.12.12' });
    });

    it('leaves fixed_in empty when no version can be named', async () => {
      _setCurrentReleaseForTests({ version: 'unknown', sha: null });
      const id = approved();
      expect((await setStatus(id, { status: 'fixed' })).status).toBe(200);
      expect(row(id)).toMatchObject({ status: 'fixed', fixed_in: null });
    });

    it('stores "dev" on a dev build', async () => {
      const id = approved();
      expect((await setStatus(id, { status: 'fixed' })).status).toBe(200);
      expect(row(id)).toMatchObject({ status: 'fixed', fixed_in: 'dev' });
    });

    it('sets fixed_in only on a move to fixed', async () => {
      _setCurrentReleaseForTests({ version: 'v26.12.15', sha: 'a'.repeat(40) });
      const id = approved();
      expect((await setStatus(id, { status: 'in_progress' })).status).toBe(200);
      expect(row(id)).toMatchObject({ status: 'in_progress', fixed_in: null });
    });

    it('logs the move and the version, never the feedback text', async () => {
      _setCurrentReleaseForTests({ version: 'v26.12.15', sha: 'a'.repeat(40) });
      const info = vi.spyOn(logger, 'info');
      try {
        const id = approved();
        await setStatus(id, { status: 'fixed', note: 'A private-looking note.' });
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({ feedbackId: id, from: 'approved', to: 'fixed', fixedIn: 'v26.12.15' }),
          'feedback: admin changed status',
        );
        const logged = JSON.stringify(info.mock.calls);
        expect(logged).not.toContain('cut off');
        expect(logged).not.toContain('private-looking');
      } finally {
        info.mockRestore();
      }
    });
  });

  it('409 lists what is allowed from the current status', async () => {
    const id = seedFeedback();
    const res = await setStatus(id, { status: 'in_progress' });
    expect(res.status).toBe(409);
    expect(res.body.allowed).toEqual(['approved', 'not_planned']);
  });

  it('stores the note, keeps an earlier note when none is given, and ignores a blank one', async () => {
    const id = seedFeedback();
    await setStatus(id, { status: 'approved', note: '  Planned for next week.  ' });
    expect((await request(app).get(`/api/admin/feedback/${id}`).set('Cookie', asAdmin())).body.feedback.admin_note)
      .toBe('Planned for next week.');
    await setStatus(id, { status: 'in_progress' });
    await setStatus(id, { status: 'approved', note: '   ' });
    const row = getDb().prepare('SELECT admin_note FROM feedback WHERE id = ?').get(id);
    expect(row).toEqual({ admin_note: 'Planned for next week.' });
  });

  it('accepts a note of exactly 1000 characters and refuses 1001 with a 400', async () => {
    const id = seedFeedback();
    const over = await setStatus(id, { status: 'approved', note: 'n'.repeat(1001) });
    expect(over.status).toBe(400);
    expect(events(id)).toHaveLength(1);
    expect((await setStatus(id, { status: 'approved', note: 'n'.repeat(1000) })).status).toBe(200);
  });

  it.each([
    ['an unknown status', { status: 'bogus' }],
    ['no status', { note: 'hi' }],
    ['an unknown field', { status: 'approved', fixed_in: 'v1' }],
    ['a non-string note', { status: 'approved', note: 5 }],
  ])('refuses %s with a 400 and changes nothing', async (_n, body) => {
    const id = seedFeedback();
    expect((await setStatus(id, body)).status).toBe(400);
    expect(getDb().prepare('SELECT status FROM feedback WHERE id = ?').get(id)).toEqual({ status: 'submitted' });
    expect(events(id)).toHaveLength(1);
  });

  it('404s for an unknown item and writes nothing', async () => {
    expect((await setStatus(999, { status: 'approved' })).status).toBe(404);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback_events').get()).toEqual({ n: 0 });
  });

  it('rolls the status back when the event cannot be written (one transaction)', async () => {
    const id = seedFeedback();
    getDb().exec('CREATE TRIGGER no_events BEFORE INSERT ON feedback_events WHEN NEW.actor = \'admin\' BEGIN SELECT RAISE(ABORT, \'nope\'); END');
    const res = await setStatus(id, { status: 'approved' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong. Please try again.' }); // appErrorHandler's generic message
    expect(getDb().prepare('SELECT status FROM feedback WHERE id = ?').get(id)).toEqual({ status: 'submitted' });
  });
});

describe('push to admins on new feedback', () => {
  const settle = () => new Promise(r => setImmediate(r));

  function configureNtfy(userId: number, url = 'https://ntfy.example.test/my-topic', token = 'made-up-token') {
    setSetting('ntfy_url', url, userId);
    setSetting('ntfy_token', token, userId);
  }

  async function submitAs(userId: number, message = 'Please add a dark mode, thanks.') {
    const res = await request(app).post('/api/feedback').set('Cookie', cookie(userId)).send({
      message, links: ['https://example.test/secret-link'],
    });
    await settle();
    return res;
  }

  it('sends one push to an admin who has ntfy set, with only the number in it', async () => {
    configureNtfy(admin);
    const res = await submitAs(alice);
    expect(res.status).toBe(201);
    expect(push).toHaveBeenCalledTimes(1);
    const [title, body, url, token, click] = push.mock.calls[0];
    expect(title).toBe('Price-Tracker feedback');
    expect(body).toBe(`New feedback #${res.body.id} — review in Admin`);
    expect(url).toBe('https://ntfy.example.test/my-topic');
    expect(token).toBe('made-up-token');
    expect(click).toMatch(new RegExp(`^https://[^/]+/admin\\?tab=feedback&id=${res.body.id}$`));
    const everything = JSON.stringify(push.mock.calls[0]);
    for (const secret of ['dark mode', 'secret-link', 'Alice', 'alice@example.test']) expect(everything).not.toContain(secret);
  });

  it('skips an admin without ntfy, and never pushes a non-admin, even one with ntfy set', async () => {
    const other = seedUser('other-admin@example.test', 'admin');
    configureNtfy(other, 'https://ntfy.example.test/other');
    configureNtfy(alice, 'https://ntfy.example.test/alice-topic');
    await submitAs(alice);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][2]).toBe('https://ntfy.example.test/other');
  });

  it('pushes every admin who has ntfy, each to their own topic', async () => {
    const other = seedUser('other-admin@example.test', 'admin');
    configureNtfy(admin, 'https://ntfy.example.test/one');
    configureNtfy(other, 'https://ntfy.example.test/two');
    await submitAs(alice);
    expect(push.mock.calls.map(c => c[2]).sort()).toEqual(['https://ntfy.example.test/one', 'https://ntfy.example.test/two']);
  });

  it('does not push an admin about feedback they sent themselves, but still pushes the other admins', async () => {
    const other = seedUser('other-admin@example.test', 'admin');
    configureNtfy(admin, 'https://ntfy.example.test/mine');
    configureNtfy(other, 'https://ntfy.example.test/other');
    const res = await submitAs(admin);
    expect(res.status).toBe(201);
    expect(push.mock.calls.map(c => c[2])).toEqual(['https://ntfy.example.test/other']);
  });

  it('pushes admins in parallel: a slow ntfy server does not hold up the others', async () => {
    const other = seedUser('other-admin@example.test', 'admin');
    configureNtfy(admin, 'https://ntfy.example.test/slow');
    configureNtfy(other, 'https://ntfy.example.test/fast');
    push.mockImplementationOnce(() => new Promise(() => {})); // the first admin's never settles
    void notifyAdminsOfFeedback(1); // deliberately not awaited
    await settle();
    expect(push.mock.calls.map(c => c[2])).toEqual(['https://ntfy.example.test/slow', 'https://ntfy.example.test/fast']);
  });

  it('does not push for an inactive admin', async () => {
    configureNtfy(admin);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(admin);
    await submitAs(alice);
    expect(push).not.toHaveBeenCalled();
  });

  it('does not push for a refused submission', async () => {
    configureNtfy(admin);
    const res = await submitAs(alice, '   ');
    expect(res.status).toBe(400);
    expect(push).not.toHaveBeenCalled();
  });

  it('a sender that rejects, returns false or throws never breaks the submit', async () => {
    configureNtfy(admin);
    const logError = vi.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    const logWarn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    try {
      for (const [fail, level] of [
        [() => Promise.reject(new Error('ntfy is down')), logError],
        [() => Promise.resolve(false), logWarn],
        [() => { throw new Error('sync boom'); }, logError],
      ] as const) {
        logError.mockClear();
        logWarn.mockClear();
        push.mockImplementationOnce(fail as never);
        const res = await submitAs(alice);
        expect(res.status).toBe(201);
        await settle(); // the push is fire-and-forget: let it finish before checking the log
        expect(level).toHaveBeenCalledWith(expect.objectContaining({ adminId: admin, feedbackId: res.body.id }), expect.any(String));
      }
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 3 });

      // Awaiting the push itself: it resolves (never rejects) however the sender fails.
      push.mockImplementationOnce(() => Promise.reject(new Error('ntfy is down')));
      await expect(notifyAdminsOfFeedback(seedFeedback())).resolves.toBeUndefined();
    } finally {
      logError.mockRestore();
      logWarn.mockRestore();
    }
  });

  it('logs one info line per delivered push, with ids only', async () => {
    configureNtfy(admin);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined as never);
    try {
      const id = seedFeedback();
      await notifyAdminsOfFeedback(id);
      const calls = info.mock.calls.filter(c => c[1] === 'feedback: admin push sent');
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toEqual({ adminId: admin, feedbackId: id });
    } finally {
      info.mockRestore();
    }
  });

  it('puts config.publicUrl in the click URL', async () => {
    configureNtfy(admin);
    const original = config.publicUrl;
    config.publicUrl = 'https://tracker.example.test';
    try {
      const id = seedFeedback();
      await notifyAdminsOfFeedback(id);
      expect(push.mock.calls[0][4]).toBe(`https://tracker.example.test/admin?tab=feedback&id=${id}`);
    } finally {
      config.publicUrl = original;
    }
  });

  describe('resolvePublicUrl', () => {
    it('defaults, strips trailing slashes, and falls back with a warning on a bad value', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const def = 'https://prices.schultzsolutions.tech';
        expect(resolvePublicUrl({})).toBe(def);
        expect(resolvePublicUrl({ PUBLIC_URL: '' })).toBe(def);
        expect(resolvePublicUrl({ PUBLIC_URL: 'https://tracker.example.test/' })).toBe('https://tracker.example.test');
        expect(resolvePublicUrl({ PUBLIC_URL: 'http://192.168.1.5:3100//' })).toBe('http://192.168.1.5:3100');
        expect(resolvePublicUrl({ PUBLIC_URL: 'https://h.example.test/sub/' })).toBe('https://h.example.test/sub');
        expect(warn).not.toHaveBeenCalled();
        for (const bad of [
          'not a url', 'ftp://example.test', 'javascript:alert(1)',
          'https://user:pw@h.example.test', 'https://user@h.example.test',
          'https://h.example.test/?x=1', 'https://h.example.test/#frag',
          'https://h.example.test/a b', 'https://h.example.test\\evil.test',
          'http:evil.test',
        ]) {
          warn.mockClear();
          expect(resolvePublicUrl({ PUBLIC_URL: bad })).toBe(def);
          expect(warn).toHaveBeenCalledTimes(1);
        }
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('answers the submit without waiting for a slow ntfy server', async () => {
    configureNtfy(admin);
    push.mockImplementationOnce(() => new Promise(() => {})); // never settles
    const res = await request(app).post('/api/feedback').set('Cookie', cookie(alice)).send({ message: 'hello there' });
    expect(res.status).toBe(201);
  });

  it("sends under the admin's egress policy (an admin may use a LAN ntfy)", async () => {
    configureNtfy(admin, 'http://192.168.1.20/feedback-topic');
    let seen: unknown;
    push.mockImplementationOnce(async () => { seen = currentEgressPolicy(); return true; });
    await notifyAdminsOfFeedback(seedFeedback());
    expect(seen).toEqual(ADMIN_POLICY);
  });

  it('sends at most 6 per admin per rolling hour, then resumes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    configureNtfy(admin);
    seedUser('quiet-admin@example.test', 'admin'); // no ntfy: never pushed

    for (let i = 1; i <= 8; i++) {
      await notifyAdminsOfFeedback(i);
      vi.setSystemTime(Date.now() + 60_000);
    }
    expect(MAX_PUSHES_PER_HOUR).toBe(6);
    expect(push).toHaveBeenCalledTimes(6);
    expect(push.mock.calls.map(c => c[1])).toEqual([1, 2, 3, 4, 5, 6].map(n => `New feedback #${n} — review in Admin`));

    // The first push is more than an hour old: one slot frees up, then it fills again.
    vi.setSystemTime(new Date('2026-12-01T11:00:30.000Z'));
    await notifyAdminsOfFeedback(9);
    await notifyAdminsOfFeedback(10);
    expect(push).toHaveBeenCalledTimes(7);
    vi.setSystemTime(new Date('2026-12-01T12:30:00.000Z'));
    await notifyAdminsOfFeedback(11);
    expect(push).toHaveBeenCalledTimes(8);
  });

  it('counts the cap per admin, not across admins', async () => {
    const other = seedUser('other-admin@example.test', 'admin');
    configureNtfy(admin, 'https://ntfy.example.test/one');
    for (let i = 1; i <= 6; i++) await notifyAdminsOfFeedback(i);
    configureNtfy(other, 'https://ntfy.example.test/two');
    push.mockClear();
    await notifyAdminsOfFeedback(7);
    expect(push.mock.calls.map(c => c[2])).toEqual(['https://ntfy.example.test/two']);
  });
});
