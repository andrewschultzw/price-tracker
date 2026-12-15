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
    req.on('end', async () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw);
      const body = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
      calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, encoding: req.headers['content-encoding'], body });
      const key = `${req.method} ${req.url.replace(/\/\d+\//, '/:id/')}`;
      const reply = typeof replies[key] === 'function' ? await replies[key](body) : replies[key];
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

/** A worker whose extension is polling (unless `polling: false`). */
async function makeWorker({ polling = true, ...extra } = {}) {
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
  await worker.listen();
  if (polling) await callWorker('GET', '/next');
}

/** Talk to the worker the way the extension does. */
async function callWorker(method, path, body, key = 'made-up-local-key') {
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
  const first = await callWorker('GET', '/next');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { job_id: 7, url: 'https://store.example/p/1' });
  assert.equal((await callWorker('GET', '/next')).status, 204); // already handed out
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
  await callWorker('GET', '/next');

  const res = await callWorker('POST', '/page', PAGE);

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
  await callWorker('GET', '/next');

  assert.deepEqual((await callWorker('POST', '/page', PAGE)).body, { keep_tab: true });
  assert.deepEqual(worker.state().waiting, [7]);
  assert.equal(worker.state().current, null);

  // Free to claim another (the server keeps that host waiting).
  replies['POST /api/browser-box/jobs/claim'] = { status: 204 };
  clock += 60_000;
  await worker.tick();
  assert.equal(calls.filter(c => c.path.endsWith('/claim')).length, 2);

  verdict = 'ok';
  assert.deepEqual((await callWorker('POST', '/page', PAGE)).body, { keep_tab: false });
  assert.deepEqual(worker.state().waiting, []);
});

test('after a restart, a parked tab still reaches the server, which decides', async () => {
  // The worker remembers nothing about job 99; the server still has it waiting.
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 200, body: { verdict: 'challenge', keep_tab: true } };
  await makeWorker();
  const res = await callWorker('POST', '/page', { ...PAGE, job_id: 99 });
  assert.deepEqual(res.body, { keep_tab: true });
  assert.ok(calls.some(c => c.path === '/api/browser-box/jobs/99/result'));
  assert.deepEqual(worker.state().waiting, [99]);
});

test('a job the server no longer has is dropped', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 409, body: { error: 'Job is not out' } };
  await makeWorker();
  await worker.tick();
  const res = await callWorker('POST', '/page', PAGE);
  assert.deepEqual(res.body, { keep_tab: false });
  assert.equal(worker.state().current, null);
});

test('when the server cannot be reached, the page is kept for a retry', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 503 };
  await makeWorker();
  await worker.tick();
  const res = await callWorker('POST', '/page', PAGE);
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
  assert.equal((await callWorker('GET', '/next')).status, 200);
  clock += 30_000;
  assert.equal((await callWorker('GET', '/next')).status, 204);
  clock += 61_000;
  assert.equal((await callWorker('GET', '/next')).status, 200);
});

test('refuses callers without the local key (web pages cannot send it)', async () => {
  await makeWorker();
  assert.equal((await callWorker('GET', '/next', undefined, null)).status, 403);
  assert.equal((await callWorker('GET', '/next', undefined, 'wrong')).status, 403);
  assert.equal((await callWorker('POST', '/page', PAGE, null)).status, 403);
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
  const res = await callWorker('POST', '/page', { ...PAGE, html: 'x'.repeat(200) });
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

test('does not claim while no browser extension is asking for work', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  await makeWorker({ polling: false });
  await worker.tick();
  assert.equal(calls.length, 0);

  await callWorker('GET', '/next'); // the extension comes up
  clock += 60_000;
  await worker.tick();
  assert.equal(calls.length, 1);
});

test('stops claiming when the extension goes quiet', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 204 };
  await makeWorker();
  await worker.tick();
  assert.equal(calls.length, 1);
  clock += 121_000; // no /next for over two minutes
  await worker.tick();
  assert.equal(calls.length, 1);
});

test('shutting down gives back the job being loaded', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  await makeWorker();
  await worker.tick();
  await worker.shutdown();
  const abandon = calls.find(c => c.path === '/api/browser-box/jobs/7/abandon');
  assert.match(abandon.body.reason, /shutting down/);
  assert.equal(worker.state().current, null);
});

test('a lost tab gives its job back at once', async () => {
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  await makeWorker();
  const res = await callWorker('POST', '/gone', { job_id: 42, reason: 'tab closed' });
  assert.equal(res.status, 200);
  const abandon = calls.find(c => c.path === '/api/browser-box/jobs/42/abandon');
  assert.equal(abandon.body.reason, 'tab closed');
});

test('a give-back the server did not take is reported, so the extension sends it again', async () => {
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 503 };
  await makeWorker();
  const res = await callWorker('POST', '/gone', { job_id: 42, reason: 'tab closed' });
  assert.equal(res.status, 502);
});

test('a give-back for a job already finished counts as done', async () => {
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 409, body: { error: 'Job is not out' } };
  await makeWorker();
  assert.equal((await callWorker('POST', '/gone', { job_id: 42, reason: 'tab closed' })).status, 200);
});

test('a page post counts as the extension being alive (it skips /next while loading)', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 204 };
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 200, body: { verdict: 'challenge', keep_tab: true } };
  await makeWorker();
  clock += 110_000;
  await callWorker('POST', '/page', { ...PAGE, job_id: 99 });
  clock += 100_000; // 210 s since /next, 100 s since the page
  await worker.tick();
  assert.ok(calls.some(c => c.path.endsWith('/claim')));
});

test('reading /status does not count as the extension being alive', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  await makeWorker({ polling: false });
  assert.equal((await callWorker('GET', '/status')).status, 200);
  await worker.tick();
  assert.equal(calls.length, 0); // no claim: nothing but the deploy role has called
});

test('two posts for the loading job at once: the job is settled once, by the server', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  const answers = [];
  replies['POST /api/browser-box/jobs/:id/result'] = () => new Promise(r => answers.push(r));
  await makeWorker();
  await worker.tick();

  const first = callWorker('POST', '/page', PAGE);
  const second = callWorker('POST', '/page', PAGE);
  while (answers.length < 2) await new Promise(r => setTimeout(r, 5));
  answers[0]({ status: 200, body: { verdict: 'challenge', keep_tab: true } });
  assert.deepEqual((await first).body, { keep_tab: true });
  answers[1]({ status: 200, body: { verdict: 'challenge', keep_tab: true } });
  assert.deepEqual((await second).body, { keep_tab: true });

  assert.equal(worker.state().current, null);
  assert.deepEqual(worker.state().waiting, [7]);
  clock += 200_000;
  await worker.tick();
  assert.ok(!calls.some(c => c.path.endsWith('/abandon')));
});

test('a page the server finds too large is given back, not retried', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/result'] = { status: 413 };
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  await makeWorker();
  await worker.tick();
  const res = await callWorker('POST', '/page', PAGE);
  assert.deepEqual(res.body, { keep_tab: false });
  assert.ok(calls.some(c => c.path === '/api/browser-box/jobs/7/abandon'));
  assert.equal(worker.state().current, null);
});

test('the size limit counts bytes, not characters', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  await makeWorker({ maxResultBytes: 1_000 });
  await worker.tick();
  // 400 characters, 1,200 bytes in UTF-8.
  const res = await callWorker('POST', '/page', { ...PAGE, html: '€'.repeat(400) });
  assert.deepEqual(res.body, { keep_tab: false });
  assert.ok(calls.some(c => c.path === '/api/browser-box/jobs/7/abandon'));
  assert.ok(!calls.some(c => c.path === '/api/browser-box/jobs/7/result'));
});

test('a page on its way to the server is not given back by the load timeout', async () => {
  replies['POST /api/browser-box/jobs/claim'] = { status: 200, body: JOB };
  replies['POST /api/browser-box/jobs/:id/abandon'] = { status: 200, body: { ok: true } };
  let answer;
  replies['POST /api/browser-box/jobs/:id/result'] = () => new Promise(r => { answer = r; });
  await makeWorker();
  await worker.tick();

  const posting = callWorker('POST', '/page', PAGE);
  while (!answer) await new Promise(r => setTimeout(r, 5));
  clock += 200_000; // past the load timeout while the post is in flight
  await worker.tick();
  assert.ok(!calls.some(c => c.path.endsWith('/abandon')));

  answer({ status: 200, body: { verdict: 'ok', keep_tab: false } });
  assert.deepEqual((await posting).body, { keep_tab: false });
  assert.equal(worker.state().current, null);
});
