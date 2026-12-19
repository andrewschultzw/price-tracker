import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { _setDbForTesting } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { authMiddleware, adminMiddleware } from '../auth/middleware.js';
import { hashToken, newSessionId } from '../auth/tokens.js';
import { sessionToken } from '../auth/sessions.test-support.js';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { createUser, getUserById, storeRefreshToken, getRefreshTokenByHash } from '../db/user-queries.js';
import { apiKeyMiddleware } from '../auth/apiKey.js';
import adminRoutes, { mountResetPassword } from './admin.js';

// All values are made up.
function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  // The same order as index.ts: the cookie-only reset first, then the general admin mount.
  mountResetPassword(app);
  app.use('/api/admin', apiKeyMiddleware, authMiddleware, adminMiddleware, adminRoutes);
  return app;
}

function cookieFor(id: number, role: 'admin' | 'user'): string {
  return `access_token=${sessionToken({ userId: id, email: `u${id}@example.com`, role })}`;
}

let adminId: number;
let userId: number;

beforeEach(async () => {
  initSettingsCrypto(randomBytes(32).toString('hex'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  adminId = createUser({ email: 'admin@example.com', password_hash: await hashPassword('admin-old-pass'), display_name: 'Admin', role: 'admin' }).id;
  userId = createUser({ email: 'user@example.com', password_hash: await hashPassword('user-old-pass'), display_name: 'User' }).id;
});

afterEach(() => {
  _setDbForTesting(null);
  resetCrypto();
});

describe('POST /api/admin/users/:id/reset-password', () => {
  it('sets the new password and signs the user out everywhere', async () => {
    storeRefreshToken(userId, 'refresh-token-1', new Date(Date.now() + 86_400_000).toISOString(), newSessionId());
    expect(getRefreshTokenByHash(hashToken('refresh-token-1'))).toBeDefined();

    const res = await request(makeApp())
      .post(`/api/admin/users/${userId}/reset-password`)
      .set('Cookie', cookieFor(adminId, 'admin'))
      .send({ new_password: 'Temp-pass-1234' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    const hash = getUserById(userId)!.password_hash;
    expect(await verifyPassword('Temp-pass-1234', hash)).toBe(true);
    expect(await verifyPassword('user-old-pass', hash)).toBe(false);
    expect(getRefreshTokenByHash(hashToken('refresh-token-1'))).toBeUndefined();
  });

  it('refuses a password shorter than the registration minimum and changes nothing', async () => {
    const before = getUserById(userId)!.password_hash;
    const res = await request(makeApp())
      .post(`/api/admin/users/${userId}/reset-password`)
      .set('Cookie', cookieFor(adminId, 'admin'))
      .send({ new_password: 'short' });
    expect(res.status).toBe(400);
    expect(getUserById(userId)!.password_hash).toBe(before);
  });

  it('answers 404 for a user that does not exist', async () => {
    const res = await request(makeApp())
      .post('/api/admin/users/9999/reset-password')
      .set('Cookie', cookieFor(adminId, 'admin'))
      .send({ new_password: 'Temp-pass-1234' });
    expect(res.status).toBe(404);
  });

  it('is closed to a non-admin, who cannot reset anyone, themselves included', async () => {
    const before = getUserById(userId)!.password_hash;
    const res = await request(makeApp())
      .post(`/api/admin/users/${userId}/reset-password`)
      .set('Cookie', cookieFor(userId, 'user'))
      .send({ new_password: 'Temp-pass-1234' });
    expect(res.status).toBe(403);
    expect(getUserById(userId)!.password_hash).toBe(before);
  });

  it('is closed to a request with no session', async () => {
    const res = await request(makeApp())
      .post(`/api/admin/users/${userId}/reset-password`)
      .send({ new_password: 'Temp-pass-1234' });
    expect(res.status).toBe(401);
  });

  it('refuses an API key, even the shared one that acts as an admin', async () => {
    const before = getUserById(userId)!.password_hash;
    const saved = [process.env.PRICE_TRACKER_API_KEY, process.env.PRICE_TRACKER_API_KEY_USER_ID];
    process.env.PRICE_TRACKER_API_KEY = 'made-up-shared-key-for-tests';
    process.env.PRICE_TRACKER_API_KEY_USER_ID = String(adminId);
    try {
      // The key is good on the general admin mount...
      const general = await request(makeApp()).get('/api/admin/users').set('X-API-Key', 'made-up-shared-key-for-tests');
      expect(general.status).toBe(200);
      // ...but not for a reset, with or without an admin cookie alongside it.
      for (const cookie of [undefined, cookieFor(adminId, 'admin')]) {
        const req = request(makeApp()).post(`/api/admin/users/${userId}/reset-password`)
          .set('X-API-Key', 'made-up-shared-key-for-tests');
        if (cookie) req.set('Cookie', cookie);
        expect((await req.send({ new_password: 'Temp-pass-1234' })).status).toBe(401);
      }
      expect(getUserById(userId)!.password_hash).toBe(before);
    } finally {
      for (const [name, value] of [['PRICE_TRACKER_API_KEY', saved[0]], ['PRICE_TRACKER_API_KEY_USER_ID', saved[1]]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("refuses an admin's own account and changes nothing (it would end their session and revoke their keys)", async () => {
    const before = getUserById(adminId)!;
    const res = await request(makeApp())
      .post(`/api/admin/users/${adminId}/reset-password`)
      .set('Cookie', cookieFor(adminId, 'admin'))
      .send({ new_password: 'Temp-pass-1234' });
    expect(res.status).toBe(409);
    const after = getUserById(adminId)!;
    expect(after.password_hash).toBe(before.password_hash);
    expect(after.token_version).toBe(before.token_version);
    expect(await verifyPassword('admin-old-pass', after.password_hash)).toBe(true);
  });
});
