import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { createWorker } from './worker.mjs';

// A fake price-tracker: records every call and answers from `replies`.
// All data is made up.
let fake;
let calls;
let replies;

function startFake() {
  calls = [];
  replies = {};
  fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw);
      const body = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
      calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, encoding: req.headers['content-encoding'], body });
      const key = `${req.method} ${req.url.replace(/\/\d+\//, '/:id/')}`;
      const reply = typeof replies[key] === 'function' ? replies[key](body) : replies[key];
      if (!reply) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
    });
  });
  return new Promise(r => fake.listen(0, '127.0.0.1', r));
}

let clock;
let worker;

function makeWorker(extra = {}) {
  worker = createWorker({
    serverUrl: `http://127.0.0.1:${fake.address().port}`,
    token: 'made-up-token',
    localKey: 'made-up-local-key',
    port: 0,
    now: () => clock,
    log: () => {},
    claimIntervalMs: 60_000,
    loadTimeoutMs: 180_000,
    heartbeatMs: 120_000,
    ...extra,
  });
  return worker.listen();
}

/** Talk to the worker the way the extension does. */
async function local(method, path, body, key = 'made-up-local-key') {
  const res = await fetch(`http://127.0.0.1:${worker.port()}${path}`, {
    method,
    headers: { ...(key ? { 'X-PB-Key': key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

const JOB = { job_id: 7, url: 'https://store.example/p/1', host: 'store.example', lease_expires_at: '2099-01-01T00:00:00Z' };
const PAGE = { job_id: 7, html: '<html><title>Bits</title><script type="application/ld+json">{}</script></html>', final_url: 'https://store.example/p/1', http_status: 200 };

beforeEach(async () => {
  clock = 1_000_000;
  await startFake();
});

afterEach(async () => {
  await worker?.close();
  worker = undefined;
  await new Promise(r => fake.close(r));
});

test('claims with the token and hands the job to the extension once', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  await makeWorker();
  await worker.tick();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, 'Bearer made-up-token');
  const first = await local('GET', '/next');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { job_id: 7, url: 'https://store.example/p/1' });
  assert.equal((await local('GET', '/next')).status, 204); // already handed out
});

test('does not ask again while idle until the claim interval passes', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 204 };
  await makeWorker();
  await worker.tick();
  clock += 30_000;
  await worker.tick();
  assert.equal(calls.length, 1);
  clock += 30_000;
  await worker.tick();
  assert.equal(calls.length, 2);
});

test('holds one job at a time', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  await makeWorker();
  await worker.tick();
  clock += 120_000;
  await worker.tick();
  assert.equal(calls.filter(c => c.path.endsWith('/claim')).length, 1);
});

test('a normal page goes to the server gzipped; the tab can close', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 200, body: { verdict: 'ok', keep_tab: false } };
  await makeWorker();
  await worker.tick();
  await local('GET', '/next');

  const res = await local('POST', '/page', PAGE);

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { keep_tab: false });
  const result = calls.find(c => c.path === '/api/browser-box/jobs/7/result');
  assert.equal(result.encoding, 'gzip');
  assert.deepEqual(result.body, { html: PAGE.html, final_url: PAGE.final_url, http_status: 200 });
  // Free for the next job (after the claim interval).
  clock += 60_000;
  await worker.tick();
  assert.equal(calls.filter(c => c.path.endsWith('/claim')).length, 2);
});

test('a human check keeps the tab; the worker moves on; the solved page finishes it', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  let verdict = 'challenge';
  replies['POST /api/browser-box/jobs/:id/result'] = () => ({ status: 200, body: { verdict, keep_tab: verdict === 'challenge' } });
  await makeWorker();
  await worker.tick();
  await local('GET', '/next');

  assert.deepEqual((await local('POST', '/page', PAGE)).body, { keep_tab: true });
  assert.deepEqual(worker.state().waiting, [7]);
  assert.equal(worker.state().current, null);

  // Free to claim another (the server keeps that host waiting).
  replies['POST /api/browser-box/jobs/claim'] = { status: 204 };
  clock += 60_000;
  await worker.tick();
  assert.equal(calls.filter(c => c.path.endsWith('/claim')).length, 2);

  verdict = 'ok';
  assert.deepEqual((await local('POST', '/page', PAGE)).body, { keep_tab: false });
  assert.deepEqual(worker.state().waiting, []);
});

test('pages for jobs it does not hold are refused, and the tab is closed', async () => {
  await makeWorker();
  const res = await local('POST', '/page', { ...PAGE, job_id: 99 });
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { keep_tab: false });
  assert.equal(calls.length, 0);
});

test('a job the server no longer has is dropped', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 409, body: { error: 'Job is not out' } };
  await makeWorker();
  await worker.tick();
  const res = await local('POST', '/page', PAGE);
  assert.deepEqual(res.body, { keep_tab: false });
  assert.equal(worker.state().current, null);
});

test('when the server cannot be reached, the page is kept for a retry', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 503 };
  await makeWorker();
  await worker.tick();
  const res = await local('POST', '/page', PAGE);
  assert.equal(res.status, 502);
  assert.equal(worker.state().current, 7);
});

test('heartbeats a job that is still loading, and gives it back if the page never comes', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/heartbeat'] = { status: 200, body: { lease_expires_at: 'x' } };
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  await makeWorker();
  await worker.tick();
  clock += 120_000;
  await worker.tick();
  assert.ok(calls.some(c => c.path === '/api/browser-box/jobs/7/heartbeat'));
  clock += 61_000; // past the 180s load timeout
  await worker.tick();
  const abandon = calls.find(c => c.path === '/api/browser-box/jobs/7/abandon');
  assert.ok(abandon);
  assert.match(abandon.body.reason, /no page/);
  assert.equal(worker.state().current, null);
});

test('re-hands a job if the extension asked and never answered (service worker restarted)', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  await makeWorker();
  await worker.tick();
  assert.equal((await local('GET', '/next')).status, 200);
  clock += 30_000;
  assert.equal((await local('GET', '/next')).status, 204);
  clock += 61_000;
  assert.equal((await local('GET', '/next')).status, 200);
});

test('refuses callers without the local key (web pages cannot send it)', async () => {
  await makeWorker();
  assert.equal((await local('GET', '/next', undefined, null)).status, 403);
  assert.equal((await local('GET', '/next', undefined, 'wrong')).status, 403);
  assert.equal((await local('POST', '/page', PAGE, null)).status, 403);
});

test('answers no CORS preflight, so pages cannot send the key header', async () => {
  await makeWorker();
  const res = await fetch(`http://127.0.0.1:${worker.port()}/page`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-pb-key' },
  });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.equal(res.headers.get('access-control-allow-headers'), null);
});

test('rejects a page that is too large, and gives the job back', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  await makeWorker({ maxHtmlChars: 100 });
  await worker.tick();
  const res = await local('POST', '/page', { ...PAGE, html: 'x'.repeat(200) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { keep_tab: false });
  assert.ok(calls.some(c => c.path === '/api/browser-box/jobs/7/abandon'));
});

test('a failed claim is logged and retried after the interval, not thrown', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 500 };
  await makeWorker();
  await worker.tick();
  clock += 60_000;
  await worker.tick();
  assert.equal(calls.length, 2);
});
