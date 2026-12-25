import { Router, type NextFunction, type Request, type Response } from 'express';
import { pictureInUse } from '../db/pictures.js';
import { logger } from '../logger.js';
import { FILE_ID, picturesDir } from '../pictures/storage.js';

/**
 * GET /api/pictures/:id -> an item's picture, our own small copy.
 *
 * No sign-in: the id is 128 random bits and says nothing about who tracks
 * what, and an <img> can't renew an expired session. Only the owner's own
 * views name it. A picture that never was, one that is gone and one whose
 * file is missing all get the same answer.
 */
export const picturesRouter = Router();

function notFound(res: Response): void {
  res.status(404).set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }).json({ error: 'Not found' });
}

picturesRouter.get('/:id', (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!FILE_ID.test(id) || !pictureInUse(id)) {
    notFound(res);
    return;
  }
  // A picture never changes, so there is no condition a request could fail.
  delete req.headers['if-match'];
  delete req.headers['if-unmodified-since'];
  // A bare name under root, as for the feedback screenshots.
  res.sendFile(`${id}.webp`, {
    root: picturesDir(),
    acceptRanges: false,
    cacheControl: false,
    lastModified: false,
    headers: {
      'Content-Type': 'image/webp',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      // Never changes under one id. Kept by the browser, not by anything in between.
      'Cache-Control': 'private, max-age=2592000, immutable',
      'Content-Security-Policy': "default-src 'none'",
      'Content-Disposition': 'inline',
    },
  }, err => {
    if (!err || res.headersSent) return; // sent, or the browser went away
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.error({ err, id }, 'pictures: a file could not be sent');
    notFound(res);
  });
});

// Nothing else here: no list, and never the app's own page.
picturesRouter.use((_req: Request, res: Response) => notFound(res));
// An id that can't even be decoded ("%") is one that never was.
picturesRouter.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof URIError) notFound(res);
  else next(err);
});
