import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { runMigrations } from '../db/migrations.js';
import {
  createUser, getUserById, setUserPassword, endAllSessions, storeRefreshToken,
  sessionIsLive, deleteSession, deleteExpiredRefreshTokens, fillSessionIds, sessionReplacingToken,
} from '../db/user-queries.js';
import { authMiddleware, authenticateAccessToken, bearerUser } from './middleware.js';
import { signAccessToken, accessPayloadFor, verifyAccessToken, generateRefreshToken, hashToken, newSessionId } from './tokens.js';
import { hashPassword } from './passwords.js';
import { _resetRefreshGraceForTests } from './refresh-grace.js';
import { startTestSession } from './sessions.test-support.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import authRoutes, { generateSetupToken } from '../routes/auth.js';

// Access tokens bound to their session (sid): accepted only while the
// session has a live refresh token. All users and values are made up: this
// repo is public.

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  app.get('/api/thing', authMiddleware, (req: Request, res: Response) => res.json({ userId: req.user!.userId }));
  return app;
}

type Res = Awaited<ReturnType<ReturnType<typeof request>['get']>>;
function cookieValue(res: Res, name: string): string | undefined {
  const raw = res.headers['set-cookie'] as unknown;
  const list = Array.isArray(raw) ? raw as string[] : raw ? [String(raw)] : [];
  return list.map(c => new RegExp(`^${name}=([^;]*)`).exec(c)?.[1]).find(v => v !== undefined && v !== '');
}

interface Browser { access: string; refresh: string }
const sidOf = (access: string) => verifyAccessToken(access).sid;
const sessionRows = (sid: string) =>
  (getDb().prepare('SELECT COUNT(*) AS n FROM refresh_tokens WHERE session_id = ?').get(sid) as { n: number }).n;
const cookie = (b: Partial<Browser>) =>
  [b.access && `access_token=${b.access}`, b.refresh && `refresh_token=${b.refresh}`].filter(Boolean).join('; ');

let app: express.Express;
let patId: number;
let samId: number;

async function login(email = 'pat@example.test', password = 'pat-pass-123'): Promise<Browser> {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  return { access: cookieValue(res, 'access_token')!, refresh: cookieValue(res, 'refresh_token')! };
}
async function renew(b: Pick<Browser, 'refresh'>): Promise<Browser> {
  const res = await request(app).post('/api/auth/refresh').set('Cookie', cookie(b));
  expect(res.status).toBe(200);
  return { access: cookieValue(res, 'access_token')!, refresh: cookieValue(res, 'refresh_token') ?? b.refresh };
}
const logout = (b: Partial<Browser>) => request(app).post('/api/auth/logout').set('Cookie', cookie(b));
const thing = (access: string) => request(app).get('/api/thing').set('Cookie', `access_token=${access}`);

beforeEach(async () => {
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  _resetRefreshGraceForTests();
  app = makeApp();
  patId = createUser({ email: 'pat@example.test', password_hash: await hashPassword('pat-pass-123'), display_name: 'Pat' }).id;
  samId = createUser({ email: 'sam@example.test', password_hash: await hashPassword('sam-pass-123'), display_name: 'Sam' }).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  _setDbForTesting(null);
});

describe('a session id, kept for the life of a session', () => {
  it('login starts a new session each time, stored with its refresh token', async () => {
    const a = await login();
    const b = await login();
    expect(sidOf(a.access)).toMatch(/^[0-9a-f]{32}$/);
    expect(sidOf(b.access)).not.toBe(sidOf(a.access));
    expect(sessionRows(sidOf(a.access)!)).toBe(1);
    expect(sessionRows(sidOf(b.access)!)).toBe(1);
  });

  it('register starts a session', async () => {
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
    const setup = generateSetupToken();
    const res = await request(app).post('/api/auth/register')
      .send({ email: 'first@example.test', password: 'first-pass-123', display_name: 'First', setup_token: setup });
    expect(res.status).toBe(201);
    const access = cookieValue(res, 'access_token')!;
    expect(sessionRows(sidOf(access)!)).toBe(1);
    expect((await thing(access)).status).toBe(200);
  });

  it('a password change starts a new session for this browser and ends the old one', async () => {
    const before = await login();
    const res = await request(app).post('/api/auth/change-password').set('Cookie', cookie(before))
      .send({ current_password: 'pat-pass-123', new_password: 'pat-pass-456' });
    expect(res.status).toBe(200);
    const after = cookieValue(res, 'access_token')!;
    expect(sidOf(after)).not.toBe(sidOf(before.access));
    expect(sessionRows(sidOf(before.access)!)).toBe(0);
    expect((await thing(after)).status).toBe(200);
    expect((await thing(before.access)).status).toBe(401);
  });

  it('a renewal keeps the session id, so a token signed before the rotation still works after it', async () => {
    const first = await login();
    const second = await renew(first);
    const third = await renew(second);
    expect(sidOf(second.access)).toBe(sidOf(first.access));
    expect(sidOf(third.access)).toBe(sidOf(first.access));
    expect(sessionRows(sidOf(first.access)!)).toBe(1);
    expect((await thing(first.access)).status).toBe(200);
  });

  it('a refresh cookie that cookie-parser reads as an object (j:...) is a 401, not a 500', async () => {
    const res = await request(app).post('/api/auth/refresh')
      .set('Cookie', `refresh_token=${encodeURIComponent('j:{"a":1}')}`);
    expect(res.status).toBe(401);
  });

  it('a grace renewal (the old refresh token, just rotated) signs in the same session', async () => {
    const first = await login();
    await renew(first);
    const res = await request(app).post('/api/auth/refresh').set('Cookie', `refresh_token=${first.refresh}`);
    expect(res.status).toBe(200);
    const grace = cookieValue(res, 'access_token')!;
    expect(cookieValue(res, 'refresh_token')).toBeUndefined();
    expect(sidOf(grace)).toBe(sidOf(first.access));
    expect((await thing(grace)).status).toBe(200);
  });
});

describe('logout ends the whole session at once', () => {
  it('the gap: a renewal reply that lands after the logout carries a dead access token and refresh token', async () => {
    const old = await login();
    const late = await renew(old); // in flight while the browser logs out with the old cookies
    expect((await logout(old)).status).toBe(200);
    expect((await thing(late.access)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', `refresh_token=${late.refresh}`)).status).toBe(401);
    expect(sessionRows(sidOf(old.access)!)).toBe(0);
  });

  it('with the refresh cookie alone', async () => {
    const b = await login();
    expect((await logout({ refresh: b.refresh })).status).toBe(200);
    expect((await thing(b.access)).status).toBe(401);
  });

  it('with the access cookie alone', async () => {
    const b = await login();
    expect((await logout({ access: b.access })).status).toBe(200);
    expect(sessionRows(sidOf(b.access)!)).toBe(0);
    expect((await thing(b.access)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', `refresh_token=${b.refresh}`)).status).toBe(401);
  });

  it('after a restart (no rotation record), a live access cookie still names the session to end', async () => {
    const old = await login();
    const current = await renew(old);
    _resetRefreshGraceForTests();
    expect((await logout({ refresh: old.refresh, access: current.access })).status).toBe(200);
    expect((await thing(current.access)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', `refresh_token=${current.refresh}`)).status).toBe(401);
  });

  it('with only the first refresh cookie of a session renewed more than five times in the window', async () => {
    // The rotation record's chain stops at five hops; its session id reaches the rest.
    let b = await login();
    const first = b;
    for (let i = 0; i < 7; i++) b = await renew(b);
    expect((await logout({ refresh: first.refresh })).status).toBe(200);
    expect(sessionRows(sidOf(first.access)!)).toBe(0);
    expect((await thing(b.access)).status).toBe(401);
  });

  it('ends every refresh token of the session, not only the one presented', async () => {
    const b = await login();
    const sid = sidOf(b.access)!;
    storeRefreshToken(patId, generateRefreshToken(), new Date(Date.now() + 86_400_000).toISOString(), sid);
    expect(sessionRows(sid)).toBe(2);
    expect((await logout({ refresh: b.refresh })).status).toBe(200);
    expect(sessionRows(sid)).toBe(0);
  });

  // The renewal reply never reached the browser, which still holds the old
  // refresh token; the rotation record is gone (a restart, or more than 30
  // seconds). The replacement row names the session (rotated_from).
  it('with only the old refresh cookie after a restart, or past the 30 seconds: the replacement row names it', async () => {
    const old = await login();
    const late = await renew(old);
    _resetRefreshGraceForTests();
    const info = vi.spyOn(logger, 'info');
    expect((await logout({ refresh: old.refresh })).status).toBe(200);
    expect((await thing(late.access)).status).toBe(401);
    expect(sessionRows(sidOf(old.access)!)).toBe(0);
    expect(info).toHaveBeenCalledWith({ userId: patId }, 'auth: logout named the session by a replaced refresh token');
    expect(JSON.stringify(info.mock.calls)).not.toContain(old.refresh);
  });

  it('the replaced token never renews: after a restart it is a 401, and the session lives on', async () => {
    const old = await login();
    const late = await renew(old);
    _resetRefreshGraceForTests();
    const res = await request(app).post('/api/auth/refresh').set('Cookie', cookie({ refresh: old.refresh }));
    expect(res.status).toBe(401);
    expect(cookieValue(res, 'access_token')).toBeUndefined();
    expect((await thing(late.access)).status).toBe(200);
    expect((await renew(late)).access).toBeTruthy();
  });

  it("a replaced token ends only its own session, not the user's others", async () => {
    const laptop = await login();
    const phone = await login();
    await renew(laptop);
    _resetRefreshGraceForTests();
    await logout({ refresh: laptop.refresh });
    expect(sessionRows(sidOf(laptop.access)!)).toBe(0);
    expect((await thing(phone.access)).status).toBe(200);
  });

  // Documented, not fixed (tasks/todo.md): two rotations later, with no
  // rotation record, the first token names nothing: only the newest row
  // carries a rotated_from, the token just before it. A browser holds the
  // newest token or the one before.
  it('known gap: a refresh cookie two rotations old, after a restart', async () => {
    const first = await login();
    const second = await renew(first);
    const third = await renew(second);
    _resetRefreshGraceForTests();
    expect((await logout({ refresh: first.refresh })).status).toBe(200);
    expect((await thing(third.access)).status).toBe(200);
  });

  it("leaves the user's other sessions working", async () => {
    const laptop = await login();
    const phone = await login();
    await logout(laptop);
    expect((await thing(laptop.access)).status).toBe(401);
    expect((await thing(phone.access)).status).toBe(200);
    expect((await renew(phone)).access).toBeTruthy();
  });

  it("an access cookie naming another user's session ends nothing of theirs", async () => {
    const theirs = await login('sam@example.test', 'sam-pass-123');
    const forged = signAccessToken(accessPayloadFor(getUserById(patId)!, sidOf(theirs.access)!));
    expect((await logout({ access: forged })).status).toBe(200);
    expect(sessionRows(sidOf(theirs.access)!)).toBe(1);
    expect((await thing(theirs.access)).status).toBe(200);
  });

  it('an access cookie that fails verification (wrong key, or expired) ends nothing', async () => {
    const b = await login();
    const { userId, email, role, tv, sid } = verifyAccessToken(b.access);
    const claims = { userId, email, role, tv, sid };
    const wrongKey = jwt.sign(claims, 'not-the-server-secret', { expiresIn: 600 });
    const expired = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 10 }, config.jwtSecret);
    for (const access of [wrongKey, expired, 'not-a-jwt']) {
      expect((await logout({ access })).status).toBe(200);
      expect(sessionRows(claims.sid!)).toBe(1);
    }
    expect((await thing(b.access)).status).toBe(200);
  });

  it('logs the user id and count, never the session id or tokens', async () => {
    const info = vi.spyOn(logger, 'info');
    const b = await login();
    await logout({ access: b.access });
    expect(info).toHaveBeenCalledWith({ userId: patId, ended: 1 }, 'auth: logout ended the rest of the session');
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of [sidOf(b.access)!, b.access, b.refresh]) expect(logged).not.toContain(secret);
  });
});

describe('what still ends every session', () => {
  it.each([
    ['endAllSessions', () => { endAllSessions(patId); }],
    ['a password reset', () => { setUserPassword(patId, 'h', { revokeApiTokens: false, mustChange: true }); }],
    ['deactivation', () => {
      getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(patId);
      getDb().prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(patId);
    }],
  ])('%s', async (_label, end) => {
    const laptop = await login();
    const phone = await login();
    end();
    expect((await thing(laptop.access)).status).toBe(401);
    expect((await thing(phone.access)).status).toBe(401);
  });

  it('a session with its rows deleted alone (tv unchanged) ends its tokens', async () => {
    const b = await login();
    getDb().prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(patId);
    expect(getUserById(patId)!.token_version).toBe(verifyAccessToken(b.access).tv);
    expect((await thing(b.access)).status).toBe(401);
  });
});

describe('tokens refused', () => {
  const claimsFor = (id: number) => {
    const u = getUserById(id)!;
    return { userId: u.id, email: u.email, role: u.role, tv: u.token_version };
  };

  it('a token with no sid (signed before sessions had ids, or by an older build)', () => {
    startTestSession(patId);
    expect(authenticateAccessToken(signAccessToken(claimsFor(patId)))).toBeNull();
  });

  it('a sid that is not a string', () => {
    const sid = startTestSession(patId);
    expect(authenticateAccessToken(signAccessToken({ ...claimsFor(patId), sid: [sid] as unknown as string }))).toBeNull();
  });

  it("a sid of another user's live session", () => {
    const samsSession = startTestSession(samId);
    expect(authenticateAccessToken(signAccessToken({ ...claimsFor(patId), sid: samsSession }))).toBeNull();
    expect(authenticateAccessToken(signAccessToken({ ...claimsFor(samId), sid: samsSession }))).not.toBeNull();
  });

  it('a made-up sid no session has', () => {
    startTestSession(patId);
    expect(authenticateAccessToken(signAccessToken({ ...claimsFor(patId), sid: newSessionId() }))).toBeNull();
  });

  it("a session whose refresh token has expired (before the cleanup deletes it)", () => {
    const sid = newSessionId();
    storeRefreshToken(patId, generateRefreshToken(), new Date(Date.now() - 1000).toISOString(), sid);
    expect(authenticateAccessToken(signAccessToken({ ...claimsFor(patId), sid }))).toBeNull();
  });

  describe('a token signed any way but HS256 with the server key', () => {
    const otherAlgorithms = (sid: string) => {
      const claims = { ...claimsFor(patId), sid };
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      return {
        // The right key, another HMAC: only the pinned algorithm list refuses it.
        HS512: jwt.sign(claims, config.jwtSecret, { algorithm: 'HS512', expiresIn: 600 }),
        none: `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ ...claims, exp: Math.floor(Date.now() / 1000) + 600 })}.`,
      };
    };

    it('is refused on every route', () => {
      const sid = startTestSession(patId);
      for (const [alg, token] of Object.entries(otherAlgorithms(sid))) {
        expect(authenticateAccessToken(token), alg).toBeNull();
        expect(bearerUser(`Bearer ${token}`), alg).toBeNull();
      }
      expect(authenticateAccessToken(signAccessToken({ ...claimsFor(patId), sid }))).not.toBeNull();
    });

    it('names no session at logout', async () => {
      const b = await login();
      const sid = sidOf(b.access)!;
      for (const access of Object.values(otherAlgorithms(sid))) {
        expect((await logout({ access })).status).toBe(200);
        expect(sessionRows(sid)).toBe(1);
      }
      expect((await thing(b.access)).status).toBe(200);
    });
  });

  it('/auth/me refuses a sid-less cookie exactly as any other route does', async () => {
    startTestSession(patId);
    const legacy = signAccessToken(claimsFor(patId));
    const me = await request(app).get('/api/auth/me').set('Cookie', `access_token=${legacy}`);
    const other = await thing(legacy);
    expect(me.status).toBe(401);
    expect(other.status).toBe(401);
    expect(me.body).toEqual(other.body);
    // The client then renews: the session's refresh token signs a bound token.
  });

  it("/api/health's Bearer: refused once the session has ended", async () => {
    const b = await login();
    expect(bearerUser(`Bearer ${b.access}`)?.userId).toBe(patId);
    await logout(b);
    expect(bearerUser(`Bearer ${b.access}`)).toBeNull();
  });
});

describe('the session lookups use the (session_id, user_id) index', () => {
  // The SQL each function really runs, planned as SQLite plans it here: no
  // ANALYZE stats, as in the app. With an index on session_id alone the
  // planner chose idx_refresh_tokens_user_id and walked all the user's rows.
  const planOf = (call: () => void): string => {
    const db = getDb();
    const prepare = vi.spyOn(db, 'prepare');
    call();
    const sql = String(prepare.mock.calls[0][0]);
    prepare.mockRestore();
    const params = ['s', 1, 'x'].slice(0, sql.split('?').length - 1);
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
    return rows.map(r => r.detail).join('\n');
  };

  const BY_SESSION_AND_USER = /USING (COVERING )?INDEX idx_refresh_tokens_session_user \(session_id=\? AND user_id=\?\)/;

  it("sessionIsLive (every request's check)", () => {
    expect(planOf(() => sessionIsLive('s', patId))).toMatch(BY_SESSION_AND_USER);
  });

  it("deleteSession (logout's delete)", () => {
    expect(planOf(() => deleteSession('s', patId))).toMatch(BY_SESSION_AND_USER);
  });

  it("sessionReplacingToken (logout's lookup by a replaced token) uses idx_refresh_tokens_rotated_from", () => {
    expect(planOf(() => sessionReplacingToken('s')))
      .toMatch(/USING INDEX idx_refresh_tokens_rotated_from \(rotated_from=\?\)/);
  });
});

describe('rotated_from (v41)', () => {
  const rotatedFrom = () => (getDb().prepare('SELECT token_hash, rotated_from FROM refresh_tokens ORDER BY id').all() as
    { token_hash: string; rotated_from: string | null }[]);

  it('a sign-in stores none; a renewal stores the hash of the token it replaced, never the token', async () => {
    const b = await login();
    expect(rotatedFrom()).toEqual([{ token_hash: hashToken(b.refresh), rotated_from: null }]);
    const r = await renew(b);
    expect(rotatedFrom()).toEqual([{ token_hash: hashToken(r.refresh), rotated_from: hashToken(b.refresh) }]);
    const stored = JSON.stringify(getDb().prepare('SELECT * FROM refresh_tokens').all());
    expect(stored).not.toContain(b.refresh);
  });

  it('v41 adds the column and index to a database without them, and leaves rows with none', () => {
    const db = getDb();
    db.exec('DROP INDEX idx_refresh_tokens_rotated_from');
    db.exec('ALTER TABLE refresh_tokens DROP COLUMN rotated_from');
    db.prepare('DELETE FROM schema_migrations WHERE version = 41').run();
    startTestSession(patId);

    runMigrations();

    expect(rotatedFrom().map(r => r.rotated_from)).toEqual([null]);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_refresh_tokens_rotated_from'").get()).toBeTruthy();
  });

  it('a rotation an older build made (no rotated_from) names nothing at logout after a restart, as before v41', async () => {
    const old = await login();
    const late = await renew(old);
    getDb().prepare('UPDATE refresh_tokens SET rotated_from = NULL').run();
    _resetRefreshGraceForTests();
    expect(sessionReplacingToken(hashToken(old.refresh))).toBeUndefined();
    await logout({ refresh: old.refresh });
    expect((await thing(late.access)).status).toBe(200);
  });
});

describe('refresh token expiry, compared like with like (ISO text)', () => {
  // On the expiry day itself, at -1 s, the exact instant and +1 s.
  const EXPIRES = '2027-01-18T12:00:00.000Z';
  const at = (offsetMs: number) => Date.parse(EXPIRES) + offsetMs;
  let sid: string;
  beforeEach(() => {
    sid = newSessionId();
    storeRefreshToken(patId, generateRefreshToken(), EXPIRES, sid);
  });

  it.each([
    [-1000, true],
    [0, false],
    [1000, false],
  ])('the session check at %i ms from expiry: live = %s', (offset, live) => {
    expect(sessionIsLive(sid, patId, at(offset))).toBe(live);
  });

  it.each([
    [-1000, 0],
    [0, 1],
    [1000, 1],
  ])('the cleanup at %i ms from expiry deletes %i', (offset, deleted) => {
    expect(deleteExpiredRefreshTokens(at(offset))).toBe(deleted);
    expect(sessionRows(sid)).toBe(1 - deleted);
  });

  it("deletes a token that expired earlier on the same day (datetime('now') text sorted it as live)", () => {
    expect(deleteExpiredRefreshTokens(at(6 * 3600 * 1000))).toBe(1);
  });
});

describe('session ids for existing rows (v40, and every start)', () => {
  const ids = () => (getDb().prepare('SELECT session_id FROM refresh_tokens ORDER BY id').all() as { session_id: string | null }[])
    .map(r => r.session_id);
  const insertOldRows = (n: number) => {
    // As a build without session ids stores them: no session_id.
    const insert = getDb().prepare('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)');
    for (let i = 0; i < n; i++) insert.run(patId, `old-hash-${i}-${Math.random()}`, '2099-01-01T00:00:00.000Z');
  };

  it('v40 adds the column and index and gives each existing row its own id', () => {
    const db = getDb();
    db.exec('DROP INDEX idx_refresh_tokens_session_user');
    db.exec('ALTER TABLE refresh_tokens DROP COLUMN session_id');
    db.prepare('DELETE FROM schema_migrations WHERE version = 40').run();
    const insert = db.prepare('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)');
    for (let i = 0; i < 6; i++) insert.run(i % 2 ? patId : samId, `pre-v40-${i}`, '2099-01-01T00:00:00.000Z');

    runMigrations();

    const filled = ids();
    expect(filled).toHaveLength(6);
    for (const id of filled) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(filled).size).toBe(6);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_refresh_tokens_session_user'").get()).toBeTruthy();
  });

  it('every start fills rows an older build wrote after a rollback, each with its own id; a second start changes nothing', () => {
    const live = startTestSession(patId);
    insertOldRows(5);
    const warn = vi.spyOn(logger, 'warn');
    runMigrations();
    expect(warn).toHaveBeenCalledWith({ sessions: 5 }, 'Gave session ids to refresh tokens an older build stored without one');
    const filled = ids();
    expect(filled[0]).toBe(live);
    expect(new Set(filled).size).toBe(6);
    expect(filled.every(id => id !== null)).toBe(true);

    runMigrations();
    expect(ids()).toEqual(filled);
    expect(fillSessionIds()).toBe(0);
  });

  it("a rollback-era row's session renews into a bound token", async () => {
    const token = generateRefreshToken();
    getDb().prepare('INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)')
      .run(patId, hashToken(token), '2099-01-01T00:00:00.000Z');
    runMigrations();
    const renewed = await renew({ refresh: token });
    expect(sidOf(renewed.access)).toBe(ids()[0]);
    expect((await thing(renewed.access)).status).toBe(200);
  });
});
