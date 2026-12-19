/**
 * The patient browser's API (scheduler/browser-box.ts). Only the box calls
 * it, with its own service token; no user session or user API token works
 * here, and this token works nowhere else.
 *
 *   POST /api/browser-box/jobs/claim           -> 200 job | 204 nothing now
 *   POST /api/browser-box/jobs/:id/heartbeat   -> 200 lease | 409 not out
 *   POST /api/browser-box/jobs/:id/result      -> 200 { verdict, keep_tab } | 409
 *   POST /api/browser-box/jobs/:id/abandon     -> 200 | 409
 *   GET  /api/browser-box/status               -> 200 status
 *
 * Mounted before the app-wide JSON parser: page HTML is far over its 100kb
 * limit, so this router parses its own bodies (up to 6mb, gzip accepted),
 * and only after the token checks out.
 */
import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { asyncRoute } from '../lib/http-errors.js';
import {
  browserBoxSettings,
  claimBrowserJob,
  heartbeatBrowserJob,
  submitBrowserResult,
  abandonBrowserJob,
  browserBoxStatus,
  BrowserJobStateError,
} from '../scheduler/browser-box.js';
import { logger } from '../logger.js';

const MAX_HTML_CHARS = 5_000_000;

function remoteAddress(req: Request): string {
  // The socket peer, not req.ip: the box talks to the app directly, and
  // req.ip would trust an X-Forwarded-For header the caller wrote itself.
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

export function browserBoxAuth(req: Request, res: Response, next: NextFunction): void {
  const s = browserBoxSettings();
  // Off, or arriving through the reverse proxy (it adds X-Forwarded-For):
  // the box calls the app directly on the LAN, so this API isn't there for
  // anyone coming in from outside.
  if (!s.enabled || req.header('x-forwarded-for') !== undefined) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (s.allowedIp && remoteAddress(req) !== s.allowedIp) {
    logger.warn({ path: req.path, remote: remoteAddress(req) }, 'browser_box_auth_failed: address not allowed');
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const header = req.header('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  const got = m ? createHash('sha256').update(m[1]).digest() : null;
  const expected = Buffer.from(s.tokenSha256, 'hex');
  if (!got || got.length !== expected.length || !timingSafeEqual(got, expected)) {
    logger.warn({ path: req.path, remote: remoteAddress(req) }, 'browser_box_auth_failed: bad token');
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

function jobId(req: Request, res: Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid job id' });
    return null;
  }
  return id;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const router = Router();
router.use(browserBoxAuth);
router.use(express.json({ limit: '6mb' }));

router.post('/jobs/claim', (_req, res) => {
  const job = claimBrowserJob(Date.now());
  if (!job) {
    res.status(204).end();
    return;
  }
  res.json(job);
});

router.post('/jobs/:id/heartbeat', (req, res) => {
  const id = jobId(req, res);
  if (id === null) return;
  const lease = heartbeatBrowserJob(id, Date.now());
  if (!lease) {
    res.status(409).json({ error: 'Job is not out' });
    return;
  }
  res.json(lease);
});

router.post('/jobs/:id/result', asyncRoute(async (req, res) => {
  const id = jobId(req, res);
  if (id === null) return;
  const { html, final_url: finalUrl, http_status: httpStatus } = req.body ?? {};
  if (typeof html !== 'string' || html.length === 0 || html.length > MAX_HTML_CHARS) {
    res.status(400).json({ error: 'html must be a non-empty string up to 5,000,000 characters' });
    return;
  }
  if (!isHttpUrl(finalUrl)) {
    res.status(400).json({ error: 'final_url must be an http(s) URL' });
    return;
  }
  if (httpStatus !== undefined && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) {
    res.status(400).json({ error: 'http_status must be an HTTP status code' });
    return;
  }
  try {
    const result = await submitBrowserResult(id, { html, finalUrl, httpStatus }, Date.now());
    res.json(result);
  } catch (err) {
    if (err instanceof BrowserJobStateError) {
      res.status(409).json({ error: 'Job is not out' });
      return;
    }
    logger.error({ jobId: id, err: err instanceof Error ? err.message : String(err) }, 'Patient browser result failed');
    res.status(500).json({ error: 'Something went wrong' });
  }
}));

router.post('/jobs/:id/abandon', (req, res) => {
  const id = jobId(req, res);
  if (id === null) return;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'unspecified';
  if (!abandonBrowserJob(id, reason, Date.now())) {
    res.status(409).json({ error: 'Job is not out' });
    return;
  }
  res.json({ ok: true });
});

router.get('/status', (_req, res) => {
  res.json(browserBoxStatus(Date.now()));
});

export default router;
