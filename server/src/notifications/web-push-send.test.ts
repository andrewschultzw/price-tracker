import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import webpush from 'web-push';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ADMIN_POLICY, EgressBlockedError, PUBLIC_ONLY } from '../net/egress.js';
import { PushSendError, sendPush } from './web-push-send.js';

/**
 * The web-push send goes through egressFetch: the push endpoint is
 * user-supplied, so it gets the policy, the deadline and the size cap.
 */

// A made-up subscription with real-shaped keys, so web-push can encrypt.
function fakeSubscription(endpoint: string) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    keys: {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: crypto.randomBytes(16).toString('base64url'),
    },
  };
}

let server: http.Server;
let port = 0;
let hits: { method?: string; headers: http.IncomingHttpHeaders; bytes: number }[] = [];
let reply: { status: number; body?: string; headers?: Record<string, string> } = { status: 201 };

beforeAll(async () => {
  const vapid = webpush.generateVAPIDKeys();
  webpush.setVapidDetails('mailto:push-test@example.test', vapid.publicKey, vapid.privateKey);
  server = http.createServer((req, res) => {
    let bytes = 0;
    req.on('data', (c: Buffer) => { bytes += c.length; });
    req.on('end', () => {
      hits.push({ method: req.method, headers: req.headers, bytes });
      res.writeHead(reply.status, reply.headers ?? {});
      res.end(reply.body ?? '');
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));

const fresh = () => { hits = []; reply = { status: 201 }; };

describe('sendPush', () => {
  it('refuses a private endpoint for a user, and nothing reaches it', async () => {
    fresh();
    const err = await sendPush(fakeSubscription(`http://127.0.0.1:${port}/push`), '{"t":1}', PUBLIC_ONLY).catch(e => e);
    expect(err).toBeInstanceOf(EgressBlockedError);
    expect(hits).toHaveLength(0);
  });

  it('sends the encrypted push with VAPID auth for the admin, one content-length', async () => {
    fresh();
    await sendPush(fakeSubscription(`http://127.0.0.1:${port}/push`), '{"t":1}', ADMIN_POLICY);
    expect(hits).toHaveLength(1);
    const h = hits[0];
    expect(h.method).toBe('POST');
    expect(h.headers.authorization).toMatch(/^vapid /);
    expect(h.headers['content-encoding']).toBe('aes128gcm');
    expect(h.headers.ttl).toBeDefined();
    expect(Number(h.headers['content-length'])).toBe(h.bytes);
    expect(h.bytes).toBeGreaterThan(0);
  });

  it('rejects a non-2xx with its status (404/410 mark the subscription stale)', async () => {
    fresh();
    reply = { status: 410, body: 'gone' };
    const err = await sendPush(fakeSubscription(`http://127.0.0.1:${port}/push`), 'x', ADMIN_POLICY).catch(e => e);
    expect(err).toBeInstanceOf(PushSendError);
    expect((err as PushSendError).statusCode).toBe(410);
  });

  it("doesn't follow a redirect", async () => {
    fresh();
    reply = { status: 307, headers: { location: `http://127.0.0.1:${port}/elsewhere` } };
    const err = await sendPush(fakeSubscription(`http://127.0.0.1:${port}/push`), 'x', ADMIN_POLICY).catch(e => e);
    expect((err as PushSendError).statusCode).toBe(307);
    expect(hits).toHaveLength(1);
  });

  it('fails a reply over the size cap instead of buffering it', async () => {
    fresh();
    reply = { status: 201, body: 'a'.repeat(200 * 1024) };
    await expect(sendPush(fakeSubscription(`http://127.0.0.1:${port}/push`), 'x', ADMIN_POLICY)).rejects.toThrow(/over \d+ bytes/);
  });

  it('an endpoint that a legacy URL parser would read as 127.0.0.1 never reaches it', async () => {
    // WHATWG reads the host as "127.0.0.1;.evil.example" (no such name); the
    // old url.parse web-push used read "127.0.0.1". Either way: no request.
    fresh();
    const endpoint = `http://127.0.0.1;.evil.example:${port}/push`;
    expect(new URL(endpoint).hostname).not.toBe('127.0.0.1');
    await expect(sendPush(fakeSubscription(endpoint), 'x', PUBLIC_ONLY)).rejects.toBeTruthy();
    expect(hits).toHaveLength(0);
  });
});
