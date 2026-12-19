import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { randomBytes } from 'crypto';

// Admin-approved password resets, end to end through the real routes.
// Made-up users, addresses and documentation IPs only: this repo is public.

vi.mock('../notifications/ntfy.js', () => ({ sendNtfyDigest: vi.fn(async () => true) }));
vi.mock('../notifications/email.js', () => ({ sendEmail: vi.fn(async () => undefined) }));
const emailConfigured = vi.hoisted(() => ({ value: true }));
vi.mock('../config.js', async orig => {
  const real = (await orig()) as Record<string, unknown>;
  return { ...real, isEmailConfigured: () => emailConfigured.value };
});

const { _setDbForTesting, getDb } = await import('../db/connection.js');
const { initializeSchema } = await import('../db/schema.js');
const { initSettingsCrypto, _resetForTests: resetCrypto } = await import('../crypto/settings-crypto.js');
const { authMiddleware, adminMiddleware } = await import('../auth/middleware.js');
const { apiKeyMiddleware } = await import('../auth/apiKey.js');
const { mountAuthRateLimits, RESET_REQUESTS_PER_HOUR, RESET_LINK_ATTEMPTS } = await import('../auth/rate-limits.js');
const { sessionTokenForUser } = await import('../auth/sessions.test-support.js');
const { hashPassword, verifyPassword } = await import('../auth/passwords.js');
const { createUser, getUserById, storeRefreshToken, deleteUser } = await import('../db/user-queries.js');
const { newSessionId } = await import('../auth/tokens.js');
const { createUserApiToken, setSetting } = await import('../db/queries.js');
const { sendEmail } = await import('../notifications/email.js');
const { sendNtfyDigest } = await import('../notifications/ntfy.js');
const { logger } = await import('../logger.js');
const { default: authRoutes } = await import('./auth.js');
const { default: adminRoutes, mountResetPassword } = await import('./admin.js');
const { default: resetRoutes, _drainResetQueueForTests, _resetPerEmailCountsForTests, PER_EMAIL_PER_DAY } = await import('./password-reset.js');
const { mountAdminPasswordResets } = await import('./admin-password-resets.js');
const { _resetResetPushCountsForTests } = await import('../auth/reset-notify.js');
const { sweepResetRequests, sha256, iso } = await import('../db/password-resets.js');
const { appErrorHandler } = await import('../lib/http-errors.js');

/** The same order as index.ts. */
function makeApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(cookieParser());
  mountAuthRateLimits(app);
  app.use('/api/auth/password-reset', resetRoutes);
  app.use('/api/auth', authRoutes);
  mountResetPassword(app);
  mountAdminPasswordResets(app);
  app.use('/api/admin', apiKeyMiddleware, authMiddleware, adminMiddleware, adminRoutes);
  app.get('/api/thing', apiKeyMiddleware, authMiddleware, (_req, res) => { res.json({ ok: true }); });
  app.use(appErrorHandler);
  return app;
}

const email = vi.mocked(sendEmail);
const push = vi.mocked(sendNtfyDigest);
const cookieFor = (id: number) => `access_token=${sessionTokenForUser(getUserById(id)!)}`;
const rows = () => getDb().prepare('SELECT * FROM password_reset_requests ORDER BY id').all() as Record<string, unknown>[];

let app: express.Express;
let adminId: number;
let patId: number;
let ip = 0;
/** A fresh documentation address per call, so the per-IP limits stay out of the way unless a test wants them. */
const nextIp = () => `198.51.100.${(ip++ % 250) + 1}`;

const ask = (address: unknown, from = nextIp()) =>
  request(app).post('/api/auth/password-reset/request').set('X-Forwarded-For', from).send({ email: address });
const approve = (id: number, cookie = cookieFor(adminId)) =>
  request(app).post(`/api/admin/password-resets/${id}/approve`).set('Cookie', cookie).send({});
const resend = (id: number) =>
  request(app).post(`/api/admin/password-resets/${id}/resend`).set('Cookie', cookieFor(adminId)).send({});
const deny = (id: number) =>
  request(app).post(`/api/admin/password-resets/${id}/deny`).set('Cookie', cookieFor(adminId)).send({});
const check = (token: string) =>
  request(app).post('/api/auth/password-reset/check').set('X-Forwarded-For', nextIp()).send({ token });
const complete = (token: string, newPassword = 'pats-new-pass-1') =>
  request(app).post('/api/auth/password-reset/complete').set('X-Forwarded-For', nextIp()).send({ token, new_password: newPassword });
const login = (address: string, password: string) =>
  request(app).post('/api/auth/login').set('X-Forwarded-For', nextIp()).send({ email: address, password });

/** The token from the last email sent. */
function lastToken(): string {
  const [, content] = email.mock.calls[email.mock.calls.length - 1];
  return /#t=([A-Za-z0-9_-]{43})/.exec(content.text)![1];
}

async function requestAndApprove(): Promise<{ id: number; token: string }> {
  await ask('pat@example.test');
  await _drainResetQueueForTests();
  const id = rows()[0].id as number;
  expect((await approve(id)).status).toBe(200);
  return { id, token: lastToken() };
}

beforeEach(async () => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDbForTesting(db);
  initializeSchema();
  _resetPerEmailCountsForTests();
  _resetResetPushCountsForTests();
  emailConfigured.value = true;
  email.mockReset();
  email.mockResolvedValue(undefined);
  push.mockClear();
  app = makeApp();
  adminId = createUser({ email: 'admin@example.test', password_hash: await hashPassword('admin-pass-1'), display_name: 'Admin', role: 'admin' }).id;
  patId = createUser({ email: 'pat@example.test', password_hash: await hashPassword('pats-old-pass'), display_name: 'Pat' }).id;
  setSetting('ntfy_url', 'https://ntfy.example.test/admin-topic', adminId);
});

afterEach(async () => {
  await _drainResetQueueForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  _setDbForTesting(null);
  resetCrypto();
});

describe('asking for a reset', () => {
  it('replies 202 and records one pending request, pushing the admins with no address in it', async () => {
    const res = await ask('pat@example.test');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ ok: true });
    await _drainResetQueueForTests();
    expect(rows()).toMatchObject([{ user_id: patId, status: 'pending', request_count: 1 }]);
    expect(push).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(push.mock.calls)).not.toMatch(/pat@|Pat\b/);
    expect(push.mock.calls[0][4]).toMatch(/\/admin\?tab=resets&id=\d+$/);
    expect(email).not.toHaveBeenCalled();
  });

  it('records nothing for an unknown or inactive account', async () => {
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(patId);
    expect((await ask('pat@example.test')).status).toBe(202);
    expect((await ask('nobody@example.test')).status).toBe(202);
    await _drainResetQueueForTests();
    expect(rows()).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it.each([[undefined], [''], ['not-an-email'], [42], ['a'.repeat(250) + '@x.test']])('refuses a malformed address (%s) with 400', async bad => {
    expect((await ask(bad)).status).toBe(400);
  });

  it('gives every address the same reply: status, body and headers', async () => {
    getDb().prepare(`INSERT INTO users (email, password_hash, display_name, is_active) VALUES ('gone@example.test', 'h', 'Gone', 0)`).run();
    // Use up one address's daily allowance, so the next ask for it is silently dropped.
    for (let i = 0; i < PER_EMAIL_PER_DAY; i++) await ask('limited@example.test');
    await ask('pat@example.test'); // makes the next Pat request a repeat
    await _drainResetQueueForTests();
    const shape = (res: request.Response) => {
      const headers = { ...res.headers };
      delete headers.date;
      for (const h of Object.keys(headers)) if (h.startsWith('ratelimit')) delete headers[h];
      return { status: res.status, body: res.body, headers };
    };
    const replies = [];
    for (const address of ['pat@example.test', 'nobody@example.test', 'gone@example.test', 'limited@example.test', 'PAT@example.test']) {
      replies.push(shape(await ask(address)));
    }
    for (const r of replies) expect(r).toEqual(replies[0]);
  });

  it('looks the account up only after the reply has gone, and a failing lookup changes nothing for the caller', async () => {
    const events: string[] = [];
    const outer = express();
    outer.use((_req, res, next) => { res.on('finish', () => events.push('replied')); next(); });
    outer.use(app);
    const db = getDb();
    const realPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('FROM users WHERE email')) {
        events.push('lookup');
        throw new Error('database is locked');
      }
      return realPrepare(sql);
    }) as never);
    const error = vi.spyOn(logger, 'error').mockImplementation((() => undefined) as never);
    const res = await request(outer).post('/api/auth/password-reset/request').set('X-Forwarded-For', nextIp())
      .send({ email: 'pat@example.test' });
    await _drainResetQueueForTests();
    expect(res.status).toBe(202);
    expect(events).toEqual(['replied', 'lookup']);
    expect(error).toHaveBeenCalledWith(expect.anything(), 'password reset: could not record a request');
  });

  it('matches the address without regard to case when exactly one account matches', async () => {
    await ask('PAT@Example.Test');
    await _drainResetQueueForTests();
    expect(rows()).toMatchObject([{ user_id: patId }]);
  });

  it('with two accounts differing only by case, matches only an exact address', async () => {
    const other = createUser({ email: 'PAT@example.test', password_hash: 'h', display_name: 'Other Pat' }).id;
    await ask('Pat@Example.test'); // neither exactly: dropped
    await ask('PAT@example.test'); // exactly the second
    await _drainResetQueueForTests();
    expect(rows()).toMatchObject([{ user_id: other }]);
  });

  it('a repeat while a request is open only counts it: no second push, and a live link keeps working', async () => {
    const { token } = await requestAndApprove();
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    expect(rows()).toMatchObject([{ status: 'approved', request_count: 2 }]);
    expect(push).toHaveBeenCalledTimes(1);
    expect((await check(token)).body).toEqual({ valid: true });
  });

  it(`drops asks past ${PER_EMAIL_PER_DAY} a day for one address, silently`, async () => {
    for (let i = 0; i < PER_EMAIL_PER_DAY + 1; i++) expect((await ask('pat@example.test')).status).toBe(202);
    await _drainResetQueueForTests();
    expect(rows()).toMatchObject([{ request_count: PER_EMAIL_PER_DAY }]);
  });

  it('a request 7 days old is expired by a new one, which starts fresh and pushes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
    _resetPerEmailCountsForTests();
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    expect(rows()).toMatchObject([{ status: 'expired' }, { status: 'pending', request_count: 1 }]);
    expect(push).toHaveBeenCalledTimes(2);
  });

  it(`limits asks per IP (${RESET_REQUESTS_PER_HOUR} an hour), however the path is spelled`, async () => {
    const from = '203.0.113.7';
    for (let i = 0; i < RESET_REQUESTS_PER_HOUR; i++) expect((await ask(`x${i}@example.test`, from)).status).toBe(202);
    const odd = await request(app).post('/api/auth//Password-Reset/request/').set('X-Forwarded-For', from).send({ email: 'y@example.test' });
    expect(odd.status).toBe(429);
  });
});

describe('approving', () => {
  it("emails a one-hour link to the account's stored address, and records who approved", async () => {
    await ask('PAT@example.test');
    await _drainResetQueueForTests();
    const id = rows()[0].id as number;
    const res = await request(app).post(`/api/admin/password-resets/${id}/approve`).set('Cookie', cookieFor(adminId))
      .send({ to: 'attacker@example.test', recipient: 'attacker@example.test', email: 'attacker@example.test' });
    expect(res.status).toBe(200);
    expect(email).toHaveBeenCalledTimes(1);
    const [to, content] = email.mock.calls[0];
    expect(to).toBe('pat@example.test');
    expect(content.text).toMatch(/\/reset-password#t=[A-Za-z0-9_-]{43}/);
    const token = lastToken();
    const row = rows()[0];
    expect(row).toMatchObject({ status: 'approved', token_hash: sha256(token), decided_by: adminId });
    expect(row.email_sent_at).not.toBeNull();
    const ttl = Date.parse(`${row.token_expires_at}Z`) - Date.parse(`${row.decided_at}Z`);
    expect(ttl).toBe(60 * 60 * 1000);
  });

  it('a second approve is refused (409) and sends nothing more', async () => {
    const { id } = await requestAndApprove();
    expect((await approve(id)).status).toBe(409);
    expect(email).toHaveBeenCalledTimes(1);
  });

  it('without email set up: 503 and nothing changes', async () => {
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    emailConfigured.value = false;
    expect((await approve(rows()[0].id as number)).status).toBe(503);
    expect(rows()[0]).toMatchObject({ status: 'pending', token_hash: null });
  });

  it('when the email fails: 502, the request goes back to pending, and no log line holds the address', async () => {
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    const lines: string[] = [];
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { lines.push(JSON.stringify(args)); }) as never);
    }
    email.mockRejectedValueOnce(Object.assign(new Error('550 5.1.1 <pat@example.test>: no such user'), {
      code: 'EENVELOPE', responseCode: 550, rejected: ['pat@example.test'], response: '550 <pat@example.test> unknown',
    }));
    const res = await approve(rows()[0].id as number);
    expect(res.status).toBe(502);
    expect(rows()[0]).toMatchObject({ status: 'pending', token_hash: null, token_expires_at: null });
    expect(lines.join('\n')).toContain('EENVELOPE');
    expect(lines.join('\n')).not.toContain('pat@example');
  });

  it('a deny that lands while the email is being sent is not undone by its failure', async () => {
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    const id = rows()[0].id as number;
    email.mockImplementationOnce(async () => {
      expect((await deny(id)).status).toBe(200);
      throw new Error('smtp down');
    });
    expect((await approve(id)).status).toBe(502);
    expect(rows()[0]).toMatchObject({ status: 'denied', token_hash: null });
  });

  it('a deny that lands while the email is being sent makes the approve report 409, not success', async () => {
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    const id = rows()[0].id as number;
    email.mockImplementationOnce(async () => {
      expect((await deny(id)).status).toBe(200);
    });
    const res = await approve(id);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/will not work/);
    expect(rows()[0]).toMatchObject({ status: 'denied', token_hash: null, email_sent_at: null });
  });

  it('when a resend fails, says the earlier link is dead too, and the request is back to pending', async () => {
    const { id, token } = await requestAndApprove();
    email.mockRejectedValueOnce(Object.assign(new Error('smtp down'), { code: 'ECONNECTION' }));
    const res = await resend(id);
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/earlier link no longer works/);
    expect(rows()[0]).toMatchObject({ status: 'pending', token_hash: null });
    expect((await check(token)).body).toEqual({ valid: false });
  });

  it('is refused for an API key (401), a non-admin (403), your own account (400), and a non-JSON body (415)', async () => {
    await ask('pat@example.test');
    await ask('admin@example.test');
    await _drainResetQueueForTests();
    const [patReq, adminReq] = rows().map(r => r.id as number);
    const key = createUserApiToken(adminId, 'admin key');
    expect((await request(app).post(`/api/admin/password-resets/${patReq}/approve`).set('x-api-key', key.token).send({})).status).toBe(401);
    expect((await approve(patReq, cookieFor(patId))).status).toBe(403);
    expect((await approve(adminReq)).status).toBe(400);
    const form = await request(app).post(`/api/admin/password-resets/${patReq}/approve`).set('Cookie', cookieFor(adminId))
      .type('form').send('x=1');
    expect(form.status).toBe(415);
    expect(email).not.toHaveBeenCalled();
  });

  it('lists open requests with the account, and counts pending ones for the badge', async () => {
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    const list = await request(app).get('/api/admin/password-resets').set('Cookie', cookieFor(adminId));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject([{ user_id: patId, email: 'pat@example.test', display_name: 'Pat', status: 'pending', email_verified_at: null }]);
    expect(list.body[0]).not.toHaveProperty('token_hash');
    const count = await request(app).get('/api/admin/password-resets/count').set('Cookie', cookieFor(adminId));
    expect(count.body).toEqual({ pending: 1 });
  });
});

describe('using the link', () => {
  it('sets the new password, ends every session and API key, and marks the email verified', async () => {
    storeRefreshToken(patId, 'pats-refresh', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    const key = createUserApiToken(patId, 'extension');
    const oldSession = cookieFor(patId);
    const { token } = await requestAndApprove();

    expect((await check(token)).body).toEqual({ valid: true });
    const res = await complete(token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });

    expect((await login('pat@example.test', 'pats-old-pass')).status).toBe(401);
    expect((await login('pat@example.test', 'pats-new-pass-1')).status).toBe(200);
    expect((await request(app).get('/api/thing').set('Cookie', oldSession)).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').set('Cookie', 'refresh_token=pats-refresh')).status).toBe(401);
    expect((await request(app).get('/api/thing').set('x-api-key', key.token)).status).toBe(401);
    const user = getUserById(patId)!;
    expect(user.email_verified_at).not.toBeNull();
    expect(user.must_change_password).toBe(0);
    expect(rows()[0]).toMatchObject({ status: 'completed', token_hash: null });
  });

  it('works once: a second use, or two at once, gets exactly one success', async () => {
    const { token } = await requestAndApprove();
    const [a, b] = await Promise.all([complete(token, 'first-pass-1'), complete(token, 'second-pass-2')]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect((await complete(token)).status).toBe(400);
    expect((await check(token)).body).toEqual({ valid: false });
  });

  it('stops working after an hour; a new link then works', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    const { id, token } = await requestAndApprove();
    vi.setSystemTime(new Date('2026-12-01T13:01:00Z'));
    expect((await check(token)).body).toEqual({ valid: false });
    const res = await complete(token);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_or_expired');
    expect(rows()[0]).toMatchObject({ status: 'expired' });
    // Closed now: the admin can't resend this one, and the user asks again.
    expect((await resend(id)).status).toBe(409);
  });

  it('a sent link can be replaced: the old token dies, the new one works', async () => {
    const { id, token: first } = await requestAndApprove();
    expect((await resend(id)).status).toBe(200);
    const second = lastToken();
    expect(second).not.toBe(first);
    expect((await complete(first)).status).toBe(400);
    expect((await complete(second)).status).toBe(200);
  });

  it('a link that ran out without being opened can be replaced by the admin', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    const { id, token: first } = await requestAndApprove();
    vi.setSystemTime(new Date('2026-12-01T14:00:00Z'));
    expect((await resend(id)).status).toBe(200);
    expect((await complete(first)).status).toBe(400);
    expect((await complete(lastToken())).status).toBe(200);
  });

  it('asking again after the link ran out opens a new pending request, pushes the admins and counts on the badge', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    const { token } = await requestAndApprove();
    vi.setSystemTime(new Date('2026-12-01T14:00:00Z'));
    expect((await check(token)).body).toEqual({ valid: false });
    await ask('pat@example.test');
    await _drainResetQueueForTests();
    expect(rows()).toMatchObject([
      { status: 'expired', token_hash: null },
      { status: 'pending', request_count: 1 },
    ]);
    expect(push).toHaveBeenCalledTimes(2);
    const count = await request(app).get('/api/admin/password-resets/count').set('Cookie', cookieFor(adminId));
    expect(count.body).toEqual({ pending: 1 });
  });

  it('dies when denied', async () => {
    const { id, token } = await requestAndApprove();
    expect((await deny(id)).status).toBe(200);
    expect((await complete(token)).status).toBe(400);
    expect((await deny(id)).status).toBe(409);
  });

  it('dies when the password changes after approval (an admin reset), and the request is superseded', async () => {
    const { token } = await requestAndApprove();
    const reset = await request(app).post(`/api/admin/users/${patId}/reset-password`).set('Cookie', cookieFor(adminId))
      .send({ new_password: 'Temp-pass-1234' });
    expect(reset.status).toBe(200);
    expect((await complete(token)).status).toBe(400);
    expect(rows()[0]).toMatchObject({ status: 'superseded', token_hash: null });
    expect(await verifyPassword('Temp-pass-1234', getUserById(patId)!.password_hash)).toBe(true);
  });

  it('does not die when only the sessions end (the change-password limit), with the password unchanged', async () => {
    const { token } = await requestAndApprove();
    getDb().prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(patId);
    expect((await complete(token)).status).toBe(200);
  });

  it('dies when the account is deactivated; deleting the account deletes its requests', async () => {
    const { token } = await requestAndApprove();
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(patId);
    expect((await complete(token)).status).toBe(400);
    deleteUser(patId);
    expect(rows()).toEqual([]);
  });

  it('stays dead after an admin deactivates and then reactivates the account', async () => {
    const { token } = await requestAndApprove();
    const patch = (is_active: number) =>
      request(app).patch(`/api/admin/users/${patId}`).set('Cookie', cookieFor(adminId)).send({ is_active });
    expect((await patch(0)).status).toBe(200);
    expect(rows()[0]).toMatchObject({ status: 'superseded', token_hash: null });
    expect((await patch(1)).status).toBe(200);
    expect((await check(token)).body).toEqual({ valid: false });
    expect((await complete(token)).status).toBe(400);
    expect(await verifyPassword('pats-old-pass', getUserById(patId)!.password_hash)).toBe(true);
  });

  it.each([
    ['no token', { new_password: 'pats-new-pass-1' }],
    ['a short token', { token: 'abc', new_password: 'pats-new-pass-1' }],
    ['a token that is not a string', { token: 12345, new_password: 'pats-new-pass-1' }],
    ['a huge token', { token: 'a'.repeat(10_000), new_password: 'pats-new-pass-1' }],
  ])('refuses %s with the generic 400', async (_label, body) => {
    const res = await request(app).post('/api/auth/password-reset/complete').set('X-Forwarded-For', nextIp()).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_or_expired');
  });

  it('asks for a valid password without using the link', async () => {
    const { token } = await requestAndApprove();
    const res = await complete(token, 'short');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/8 to 200/);
    expect((await check(token)).body).toEqual({ valid: true });
  });

  it(`limits checks and uses per IP (${RESET_LINK_ATTEMPTS} per 15 minutes)`, async () => {
    const from = '203.0.113.8';
    const guess = 'A'.repeat(43);
    for (let i = 0; i < RESET_LINK_ATTEMPTS; i++) {
      await request(app).post('/api/auth/password-reset/check').set('X-Forwarded-For', from).send({ token: guess });
    }
    const limited = await request(app).post('/api/auth/password-reset/complete').set('X-Forwarded-For', from)
      .send({ token: guess, new_password: 'whatever-pass' });
    expect(limited.status).toBe(429);
  });
});

describe('the sweep', () => {
  it('expires open requests after 7 days and deletes closed ones after 180, leaving the rest', async () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    const day = 86_400_000;
    const insert = (status: string, requested: number, closed: number | null) => getDb().prepare(`
      INSERT INTO password_reset_requests (user_id, status, requested_at, last_requested_at, closed_at) VALUES (?, ?, ?, ?, ?)
    `).run(status === 'pending' ? patId : adminId, status, iso(requested), iso(requested), closed === null ? null : iso(closed));
    insert('pending', now - 8 * day, null);
    insert('denied', now - 200 * day, now - 181 * day);
    insert('completed', now - 30 * day, now - 29 * day);
    expect(sweepResetRequests(now)).toEqual({ expired: 1, deleted: 1 });
    expect(rows().map(r => r.status)).toEqual(['expired', 'completed']);
  });
});

describe('logging', () => {
  it('never logs an address, token or password along the whole path', async () => {
    const lines: string[] = [];
    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { lines.push(JSON.stringify(args)); }) as never);
    }
    const { token, id } = await requestAndApprove();
    await ask('nobody@example.test');
    await _drainResetQueueForTests();
    await complete('B'.repeat(43));
    await complete(token);
    await deny(id);
    const log = lines.join('\n');
    expect(log).toContain('password reset: completed');
    for (const secret of ['pat@example', 'nobody@example', token, 'pats-new-pass-1', 'B'.repeat(43)]) {
      expect(log).not.toContain(secret);
    }
  });
});
