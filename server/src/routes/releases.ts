import { Router, Request, Response } from 'express';
import { latestReleaseNotes } from '../release/releases.js';

const router = Router();

/**
 * The release this process serves and its user-facing notes, for the
 * "What's new" card. Notes are plain strings: the client shows them as text.
 * "dev" and "unknown" come back with no notes.
 */
router.get('/latest', (_req: Request, res: Response) => {
  res.json(latestReleaseNotes());
});

export default router;
