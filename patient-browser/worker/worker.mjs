/**
 * The patient browser's worker. It sits between price-tracker and the
 * companion extension in the box's Chromium:
 *
 *   price-tracker  <-- claim / heartbeat / result / abandon --  worker
 *   worker  <-- GET /next, POST /page, POST /gone (127.0.0.1) --  extension
 *
 * The worker claims at most one job at a time and holds it while the
 * browser loads it ("current"): it heartbeats it, and gives it back if no
 * page comes in time or the worker shuts down. It claims only while the
 * extension is polling, so a closed browser doesn't burn the day's budget.
 *
 * It never decides what a page is, and isn't the authority on which jobs
 * exist: any page the extension posts goes to price-tracker, which
 * classifies it, says whether to keep the tab, and answers 409 for a job
 * that is no longer out. So tabs parked on a human check survive a worker
 * restart. When the extension loses a tab (closed, crashed, browser
 * restarted) it posts /gone and the worker gives the job back.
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
  // Claim only if the extension called this recently.
  extensionQuietMs: 120_000,
  requestTimeoutMs: 30_000,
  maxHtmlChars: 5_000_000,
  // The server parses result bodies up to 6mb (after gunzip); stay under it.
  maxResultBytes: 5_800_000,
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

  /** The job the browser is loading.
   *  @type {{ job: {job_id:number,url:string,host?:string}, claimedAt:number, handedAt:number|null, lastBeat:number, posting:boolean } | null} */
  let current = null;
  /** Jobs whose tab is parked on a human check (for status only). */
  const waiting = new Set();
  let nextClaimAt = 0;
  let lastSeenAt = null;
  let ticking = false;

  async function api(method, path, body, { gzip = false } = {}) {
    const headers = { Authorization: `Bearer ${o.token}` };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8');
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
      json = undefined; // a non-JSON error page; the status says enough
    }
    return { status: res.status, body: json };
  }

  /** Give a job back. True once the server no longer has it out. */
  async function abandon(jobId, reason) {
    try {
      const res = await api('POST', `/jobs/${jobId}/abandon`, { reason });
      if (res.status === 200) log('warn', 'job given back', { jobId, reason });
      else if (res.status === 409) log('info', 'job was already finished on the server', { jobId, reason });
      else log('error', 'giving a job back failed', { jobId, reason, status: res.status });
      return res.status === 200 || res.status === 409;
    } catch (err) {
      log('error', 'could not give a job back', { jobId, reason, err: String(err) });
      return false;
    }
  }

  function extensionActive(t) {
    return lastSeenAt !== null && t - lastSeenAt <= o.extensionQuietMs;
  }

  /** One pass: give up on a stuck load, heartbeat, or claim the next job. */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const t = now();
      if (current) {
        if (current.posting) return; // its page is on the way to the server
        const { job } = current;
        if (t - current.claimedAt >= o.loadTimeoutMs) {
          current = null;
          await abandon(job.job_id, `no page from the browser within ${Math.round(o.loadTimeoutMs / 1000)}s`);
          nextClaimAt = t + o.claimIntervalMs;
        } else if (t - current.lastBeat >= o.heartbeatMs) {
          current.lastBeat = t;
          try {
            const res = await api('POST', `/jobs/${job.job_id}/heartbeat`);
            if (res.status === 409 && current?.job.job_id === job.job_id) {
              log('warn', 'server no longer has the loading job; dropping it', { jobId: job.job_id });
              current = null;
            } else if (res.status !== 200 && res.status !== 409) {
              log('error', 'heartbeat failed', { jobId: job.job_id, status: res.status });
            }
          } catch (err) {
            log('error', 'heartbeat failed', { jobId: job.job_id, err: String(err) });
          }
        }
        return;
      }
      if (t < nextClaimAt) return;
      if (!extensionActive(t)) {
        if (lastSeenAt !== null) log('warn', 'browser extension has gone quiet; not claiming', { lastSeenAt: new Date(lastSeenAt).toISOString() });
        nextClaimAt = t + o.claimIntervalMs;
        return;
      }
      nextClaimAt = t + o.claimIntervalMs;
      try {
        const res = await api('POST', '/jobs/claim');
        if (res.status === 200 && res.body && Number.isInteger(res.body.job_id) && typeof res.body.url === 'string') {
          current = { job: res.body, claimedAt: t, handedAt: null, lastBeat: t, posting: false };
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
    const t = now();
    if (!current) return null;
    if (current.handedAt !== null && t - current.handedAt < o.rehandAfterMs) return null;
    current.handedAt = t;
    return { job_id: current.job.job_id, url: current.job.url };
  }

  function forget(jobId) {
    if (current?.job.job_id === jobId) current = null;
    waiting.delete(jobId);
  }

  /** The extension posts what a tab shows. Returns [httpStatus, body]. */
  async function page(input) {
    const jobId = input?.job_id;
    if (!Number.isInteger(jobId) || jobId <= 0) return [400, { error: 'job_id is required' }];
    if (typeof input.html !== 'string' || typeof input.final_url !== 'string') return [400, { error: 'html and final_url are required' }];

    const body = JSON.stringify({
      html: input.html,
      final_url: input.final_url,
      ...(Number.isInteger(input.http_status) ? { http_status: input.http_status } : {}),
    });
    if (input.html.length > o.maxHtmlChars || Buffer.byteLength(body, 'utf8') > o.maxResultBytes) {
      forget(jobId);
      await abandon(jobId, `page too large (${input.html.length} characters)`);
      return [200, { keep_tab: false }];
    }

    const mine = current?.job.job_id === jobId ? current : null;
    if (mine) mine.posting = true;
    let res;
    try {
      res = await api('POST', `/jobs/${jobId}/result`, body, { gzip: true });
    } catch (err) {
      log('error', 'could not post a page to the server', { jobId, err: String(err) });
      return [502, { error: 'server unreachable' }];
    } finally {
      if (mine) mine.posting = false;
    }

    if (res.status === 409) {
      forget(jobId);
      log('warn', 'server no longer has this job; closing its tab', { jobId });
      return [200, { keep_tab: false }];
    }
    if (res.status === 413) {
      forget(jobId);
      await abandon(jobId, 'page too large for the server');
      return [200, { keep_tab: false }];
    }
    if (res.status !== 200 || !res.body) {
      log('error', 'server refused a page', { jobId, status: res.status });
      return [502, { error: 'server error' }];
    }

    const { verdict, keep_tab: keepTab } = res.body;
    if (current?.job.job_id === jobId) current = null;
    if (keepTab) {
      if (!waiting.has(jobId)) log('info', 'human check: tab kept for the remote view', { jobId });
      waiting.add(jobId);
    } else {
      waiting.delete(jobId);
      log('info', 'page done', { jobId, verdict });
    }
    return [200, { keep_tab: Boolean(keepTab) }];
  }

  /** The extension lost a job's tab: give the job back now. */
  async function gone(input) {
    const jobId = input?.job_id;
    if (!Number.isInteger(jobId) || jobId <= 0) return [400, { error: 'job_id is required' }];
    forget(jobId);
    const done = await abandon(jobId, typeof input.reason === 'string' ? input.reason.slice(0, 200) : 'tab gone');
    // On failure the extension keeps the job on its list and sends it again.
    return done ? [200, { ok: true }] : [502, { error: 'could not give the job back' }];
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
    // Any call only the extension makes shows it is alive (it skips /next
    // while a tab is loading, so /next alone would look like silence).
    // /status is also read by operators and the deploy role, so it doesn't count.
    if (req.url !== '/status') lastSeenAt = now();
    try {
      if (req.method === 'GET' && req.url === '/next') {
        const job = next();
        send(res, job ? 200 : 204, job ?? undefined);
      } else if (req.method === 'POST' && req.url === '/page') {
        const [status, body] = await page(await readJson(req));
        send(res, status, body);
      } else if (req.method === 'POST' && req.url === '/gone') {
        const [status, body] = await gone(await readJson(req));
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
    return { current: current?.job.job_id ?? null, waiting: [...waiting] };
  }

  /** Stop: give back the job being loaded (a parked human check stays). */
  async function shutdown() {
    if (current) {
      const { job } = current;
      current = null;
      await abandon(job.job_id, 'worker shutting down');
    }
  }

  return {
    tick,
    state,
    shutdown,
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
