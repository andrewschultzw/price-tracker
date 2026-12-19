/**
 * Feedback from signed-in users (feedback design, PR 2).
 *
 *   POST /api/feedback                      -> 201 { id, status } | 400 | 411 | 413 | 415 | 429
 *   GET  /api/feedback                      -> 200 the caller's own feedback, newest first
 *   GET  /api/feedback/attachments/:fileId  -> the screenshot (owner or admin) | 404
 *
 * Mounted by mountFeedback() before the app-wide 100kb JSON parser, like the
 * patient browser's API: only POST / parses a larger body (screenshots, up
 * to 12mb), and only after the size and rate checks. Every other route,
 * including unknown paths under /api/feedback, keeps the app-wide limit.
 *
 * Signed-in users only, by session cookie. API keys don't reach these
 * routes: the shared key acts as the admin, who may see everyone's
 * feedback, and agent access is its own design (feedback PR 4).
 *
 * Feedback is text from strangers. It is stored as written (minus control
 * characters), never logged, and only ever rendered as text.
 */
import express, { Router, type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { authMiddleware } from '../auth/middleware.js';
import { logger } from '../logger.js';
import { asyncRoute } from '../lib/http-errors.js';
import { FEEDBACK_LIMITS as L } from '../feedback/limits.js';
import { FeedbackInputError, parseSubmission } from '../feedback/validate.js';
import { processScreenshot, type ProcessedImage } from '../feedback/images.js';
import { notifyAdminsOfFeedback } from '../feedback/notify-admins.js';
import { FILE_ID, newFileId, removeFiles, saveFile, uploadsDir } from '../feedback/storage.js';
import {
  countFeedbackSince,
  createFeedback,
  getAttachmentOwner,
  listFeedbackForUser,
  userStorageBytes,
  type NewAttachment,
} from '../feedback/queries.js';

const TOO_LARGE = 'That is too large. Try fewer or smaller screenshots.';
const UNREADABLE = 'That feedback could not be read. Please try again.';

/** Refuse a body by its declared size before reading any of it. */
function bodySizeGuard(req: Request, res: Response, next: NextFunction): void {
  const declared = req.header('content-length');
  if (req.header('transfer-encoding') !== undefined || declared === undefined || !/^\d+$/.test(declared)) {
    res.status(411).json({ error: 'Length required' });
    return;
  }
  if (Number(declared) > L.bodyMaxBytes) {
    logger.info({ userId: req.user?.userId, bytes: Number(declared) }, 'feedback: submission refused, body too large');
    res.status(413).json({ error: TOO_LARGE });
    return;
  }
  next();
}

const RATE_LIMITED = 'You have sent a lot of feedback recently. Please try again later.';

/**
 * Every attempt, refused ones included, counted in memory before the body
 * is read: bounds the work bad uploads can cause.
 */
function attemptsLimit(limit: number) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit,
    // Every route here runs after authMiddleware, so there is always a user.
    keyGenerator: req => `user:${req.user!.userId}`,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      logger.info({ userId: req.user?.userId, limit: 'attempts/hour' }, 'feedback: submission rate limited');
      res.status(429).json({ error: RATE_LIMITED });
    },
  });
}

/**
 * Accepted submissions (5/hour, 20/day) are counted from the table itself,
 * not in memory: refusals don't use them up, a dropped connection can't
 * hand the count back, and a restart doesn't reset them.
 */
function checkAccepted(userId: number, limits: FeedbackRateLimits): void {
  const now = Date.now();
  const lastHour = countFeedbackSince(userId, new Date(now - 60 * 60 * 1000).toISOString());
  const lastDay = countFeedbackSince(userId, new Date(now - 24 * 60 * 60 * 1000).toISOString());
  if (lastHour >= limits.perHour || lastDay >= limits.perDay) {
    throw new FeedbackInputError(RATE_LIMITED, 429);
  }
}

export interface FeedbackRateLimits {
  perHour: number;
  perDay: number;
  attemptsPerHour: number;
}

const DEFAULT_RATE_LIMITS: FeedbackRateLimits = { perHour: L.perHour, perDay: L.perDay, attemptsPerHour: L.attemptsPerHour };

/** A fresh router with its own rate-limit counters (tests make one each). */
export function createFeedbackRouter(limits: FeedbackRateLimits = DEFAULT_RATE_LIMITS): Router {
  const router = Router();

  router.post(
    '/',
    bodySizeGuard,
    attemptsLimit(limits.attemptsPerHour),
    express.json({ limit: L.bodyMaxBytes }),
    asyncRoute(async (req: Request, res: Response, next: NextFunction) => {
      const userId = req.user!.userId;
      try {
        checkAccepted(userId, limits); // early, before any image work
        const sub = parseSubmission(req.body);
        if (sub.screenshots.length > 0 && userStorageBytes(userId) >= L.storagePerUserBytes) {
          throw new FeedbackInputError('You have stored the most screenshots we can keep. Send this without screenshots.', 413);
        }

        const images: ProcessedImage[] = [];
        for (const s of sub.screenshots) images.push(await processScreenshot(s));
        const newBytes = images.reduce((n, i) => n + i.data.length, 0);

        // From here to the insert is synchronous, so two submissions at once
        // can't both slip under the rate limits or the storage cap.
        checkAccepted(userId, limits);
        if (newBytes > 0 && userStorageBytes(userId) + newBytes > L.storagePerUserBytes) {
          throw new FeedbackInputError('You have stored the most screenshots we can keep. Send this without screenshots.', 413);
        }
        const attachments: NewAttachment[] = [];
        let id: number;
        try {
          for (const img of images) {
            const fileId = newFileId();
            saveFile(fileId, img.data);
            attachments.push({ file_id: fileId, bytes: img.data.length, width: img.width, height: img.height });
          }
          id = createFeedback({ userId, message: sub.message, links: sub.links, page_path: sub.page_path, attachments });
        } catch (err) {
          removeFiles(attachments.map(a => a.file_id));
          throw err;
        }

        logger.info(
          { userId, feedbackId: id, chars: Array.from(sub.message).length, links: sub.links.length, screenshots: attachments.length, bytes: newBytes },
          'feedback: submitted',
        );
        res.status(201).json({ id, status: 'submitted' });
        // After the response, not awaited: it never fails or slows the submit.
        void notifyAdminsOfFeedback(id, userId).catch(err =>
          logger.error({ err, feedbackId: id }, 'feedback: admin push failed'));
      } catch (err) {
        next(err);
      }
    }),
  );

  router.get('/', (req: Request, res: Response) => {
    res.json({ feedback: listFeedbackForUser(req.user!.userId) });
  });

  router.get('/attachments/:fileId', (req: Request, res: Response) => {
    const fileId = String(req.params.fileId);
    const owner = FILE_ID.test(fileId) ? getAttachmentOwner(fileId) : undefined;
    // Someone else's screenshot looks exactly like a missing one.
    if (!owner || (owner.user_id !== req.user!.userId && req.user!.role !== 'admin')) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    sendScreenshot(res, fileId, owner.feedback_id);
  });

  // Errors from this router: body parsing, bad input, anything unexpected.
  // Users get a short message; the log gets the detail (never the feedback text).
  router.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof FeedbackInputError) {
      logger.info({ userId: req.user?.userId, status: err.status, reason: err.message }, 'feedback: submission refused');
      res.status(err.status).json({ error: err.message });
      return;
    }
    // body-parser's own refusals (too large, bad JSON, unsupported encoding
    // or charset, short body) are 4xx with a type: the client's problem.
    const e = err as { type?: string; status?: number };
    if (typeof e.type === 'string' && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
      logger.info({ userId: req.user?.userId, type: e.type, status: e.status }, 'feedback: submission body refused');
      res.status(e.status).json({ error: e.status === 413 ? TOO_LARGE : UNREADABLE });
      return;
    }
    logger.error({ err, userId: req.user?.userId, method: req.method, path: req.path }, 'feedback: request failed');
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });

  return router;
}

/**
 * Send a stored screenshot as an inert image. The caller has already
 * checked FILE_ID and who may see it. Also used by the agent API.
 * `onSent` gets the status actually sent, once the send has finished.
 */
export function sendScreenshot(res: Response, fileId: string, feedbackId: number, onSent?: (status: number) => void): void {
  // A bare name under root: send's dot-file check sees only the name, so a
  // data folder under a dotted path still works.
  res.sendFile(`${fileId}.webp`, {
    root: uploadsDir(),
    cacheControl: false,
    lastModified: false,
    headers: {
      'Content-Type': 'image/webp',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'",
      'Content-Disposition': 'inline',
    },
  }, err => {
    if (err) {
      logger.error({ err, feedbackId, fileId }, 'feedback: screenshot file could not be sent');
      if (!res.headersSent) res.status(404).json({ error: 'Not found' });
    }
    onSent?.(res.statusCode);
  });
}

/** Mount the feedback routes. Call before the app-wide JSON parser. */
export function mountFeedback(app: express.Express, router: Router = createFeedbackRouter()): void {
  app.use('/api/feedback', cookieParser(), authMiddleware, router);
}
