/**
 * The patient browser's worker. It sits between price-tracker and the
 * companion extension in the box's Chromium:
 *
 *   price-tracker  <-- claim / heartbeat / result / abandon --  worker
 *   worker  <-- GET /next, POST /page (127.0.0.1 only) --  extension
 *
 * The worker holds at most one job that is loading ("current"), plus any
 * jobs whose tab is parked on a human check ("waiting") until Andy solves
 * it in the remote view. It never decides what a page is: price-tracker
 * classifies every page and says whether to keep the tab.
 *
 * The local API needs the X-PB-Key header. Web pages open in the same
 * browser can't send it: a custom header needs a CORS preflight, and the
 * worker never answers one. No dependencies; Node 20.
 */
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';

const DEFAULTS = {
  claimIntervalMs: 60_000,
  loadTimeoutMs: 180_000,
  heartbeatMs: 120_000,
  rehandAfterMs: 90_000,
  requestTimeoutMs: 30_000,
  maxHtmlChars: 5_000_000,
  // The extension's posted page, JSON-encoded; HTML can grow when escaped.
  maxLocalBodyBytes: 16 * 1024 * 1024,
};

/**
 * @param {object} opts
 * @param {string} opts.serverUrl  price-tracker base URL, e.g. http://app-host:3100
 * @param {string} opts.token      the box's bearer token
 * @param {string} opts.localKey   shared with the extension (X-PB-Key)
 * @param {number} opts.port       local port (0 = any, for tests)
 * @param {() => number} [opts.now]
 * @param {(level: string, msg: string, ctx?: object) => void} [opts.log]
 */
export function createWorker(opts) {
  const o = { ...DEFAULTS, ...opts };
  const now = o.now ?? Date.now;
  const log = o.log ?? defaultLog;
  const localKey = Buffer.from(o.localKey, 'utf8');

  /** @type {{ job: {job_id:number,url:string,host:string}, claimedAt:number, handedAt:number|null, lastBeat:number } | null} */
  let current = null;
  /** @type {Map<number, { job: {job_id:number,url:string,host:string}, since:number }>} */
  const waiting = new Map();
  let nextClaimAt = 0;
  let ticking = false;

  async function api(method, path, body, { gzip = false } = {}) {
    const headers = { Authorization: `Bearer ${o.token}` };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      if (gzip) {
        payload = gzipSync(payload);
        headers['Content-Encoding'] = 'gzip';
      }
    }
    const res = await fetch(`${o.serverUrl}/api/browser-box${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(o.requestTimeoutMs),
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, body: json };
  }

  async function abandon(jobId, reason) {
    try {
      const res = await api('POST', `/jobs/${jobId}/abandon`, { reason });
      log(res.status === 200 ? 'warn' : 'error', 'job given back', { jobId, reason, status: res.status });
    } catch (err) {
      log('error', 'could not give a job back', { jobId, reason, err: String(err) });
    }
  }

  /** One pass: give up on a stuck load, heartbeat, or claim the next job. */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const t = now();
      if (current) {
        if (t - current.claimedAt >= o.loadTimeoutMs) {
          const { job } = current;
          current = null;
          await abandon(job.job_id, `no page from the browser within ${Math.round(o.loadTimeoutMs / 1000)}s`);
          nextClaimAt = t + o.claimIntervalMs;
        } else if (t - current.lastBeat >= o.heartbeatMs) {
          current.lastBeat = t;
          try {
            const res = await api('POST', `/jobs/${current.job.job_id}/heartbeat`);
            if (res.status === 409) {
              log('warn', 'server no longer has the loading job; dropping it', { jobId: current.job.job_id });
              current = null;
            }
          } catch (err) {
            log('error', 'heartbeat failed', { jobId: current?.job.job_id, err: String(err) });
          }
        }
        return;
      }
      if (t < nextClaimAt) return;
      nextClaimAt = t + o.claimIntervalMs;
      try {
        const res = await api('POST', '/jobs/claim');
        if (res.status === 200 && res.body && Number.isInteger(res.body.job_id) && typeof res.body.url === 'string') {
          current = { job: res.body, claimedAt: t, handedAt: null, lastBeat: t };
          log('info', 'job claimed', { jobId: res.body.job_id, host: res.body.host });
        } else if (res.status !== 204) {
          log('error', 'claim failed', { status: res.status });
        }
      } catch (err) {
        log('error', 'claim failed', { err: String(err) });
      }
    } finally {
      ticking = false;
    }
  }

  /** The extension asks what to open. A job is handed out once, again only
   *  if the extension went quiet (its service worker restarted). */
  function next() {
    if (!current) return null;
    const t = now();
    if (current.handedAt !== null && t - current.handedAt < o.rehandAfterMs) return null;
    current.handedAt = t;
    return { job_id: current.job.job_id, url: current.job.url };
  }

  /** The extension posts what a tab shows. Returns [httpStatus, body]. */
  async function page(input) {
    const jobId = input?.job_id;
    const isCurrent = current?.job.job_id === jobId;
    if (!isCurrent && !waiting.has(jobId)) return [409, { keep_tab: false }];
    if (typeof input.html !== 'string' || typeof input.final_url !== 'string') return [400, { error: 'html and final_url are required' }];

    if (input.html.length > o.maxHtmlChars) {
      if (isCurrent) current = null;
      waiting.delete(jobId);
      await abandon(jobId, `page too large (${input.html.length} characters)`);
      return [200, { keep_tab: false }];
    }

    let res;
    try {
      res = await api('POST', `/jobs/${jobId}/result`, {
        html: input.html,
        final_url: input.final_url,
        ...(Number.isInteger(input.http_status) ? { http_status: input.http_status } : {}),
      }, { gzip: true });
    } catch (err) {
      log('error', 'could not post a page to the server', { jobId, err: String(err) });
      return [502, { error: 'server unreachable' }];
    }

    if (res.status === 409) {
      if (current?.job.job_id === jobId) current = null;
      waiting.delete(jobId);
      log('warn', 'server no longer has this job; closing its tab', { jobId });
      return [200, { keep_tab: false }];
    }
    if (res.status !== 200 || !res.body) {
      log('error', 'server refused a page', { jobId, status: res.status });
      return [502, { error: 'server error' }];
    }

    const { verdict, keep_tab: keepTab } = res.body;
    const job = isCurrent ? current.job : waiting.get(jobId).job;
    if (keepTab) {
      if (isCurrent) {
        current = null;
        waiting.set(jobId, { job, since: now() });
        log('info', 'human check: tab kept for the remote view', { jobId, host: job.host });
      }
    } else {
      if (current?.job.job_id === jobId) current = null;
      waiting.delete(jobId);
      log('info', 'page done', { jobId, host: job.host, verdict });
    }
    return [200, { keep_tab: Boolean(keepTab) }];
  }

  function authorized(req) {
    const got = Buffer.from(String(req.headers['x-pb-key'] ?? ''), 'utf8');
    return got.length === localKey.length && timingSafeEqual(got, localKey);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', c => {
        size += c.length;
        if (size > o.maxLocalBodyBytes) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });
  }

  function send(res, status, body) {
    if (body === undefined) {
      res.writeHead(status).end();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  }

  const server = http.createServer(async (req, res) => {
    // No CORS headers anywhere: a page's preflight for X-PB-Key fails.
    if (!authorized(req)) {
      send(res, 403, { error: 'forbidden' });
      return;
    }
    try {
      if (req.method === 'GET' && req.url === '/next') {
        const job = next();
        send(res, job ? 200 : 204, job ?? undefined);
      } else if (req.method === 'POST' && req.url === '/page') {
        const [status, body] = await page(await readJson(req));
        send(res, status, body);
      } else if (req.method === 'GET' && req.url === '/status') {
        send(res, 200, state());
      } else {
        send(res, 404, { error: 'not found' });
      }
    } catch (err) {
      log('error', 'local request failed', { path: req.url, err: String(err) });
      if (!res.headersSent) send(res, 400, { error: 'bad request' });
    }
  });

  function state() {
    return { current: current?.job.job_id ?? null, waiting: [...waiting.keys()] };
  }

  return {
    tick,
    state,
    listen: () => new Promise(r => server.listen(o.port, '127.0.0.1', r)),
    port: () => server.address().port,
    close: () => new Promise(r => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

function defaultLog(level, msg, ctx = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...ctx });
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}
