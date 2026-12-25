import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  currentGo, GOES_PER_HOUR, LINKS_PER_DAY, LINKS_PER_GO, startGo, stopGo, type StartResult,
} from '../many-links/goes.js';

/**
 * "Several links" on the add page: start a go, look how it is going, stop it
 * (many-links/goes.ts). A go belongs to the signed-in user; anyone else's is
 * not found. Mounted before /api/trackers, whose /:id would take "many".
 */
const router = Router();

const startSchema = z.object({
  /** Made up by the page, so that a start sent again isn't a second one. */
  key: z.string().regex(/^[\w-]{8,64}$/),
  links: z.array(z.string()).max(200),
});

type Refused = Extract<StartResult, { refused: string }>;

function refusal({ refused, left }: Refused): { status: number; error: string } {
  switch (refused) {
    case 'other_links':
      return { status: 409, error: 'These are not the links this was started with. Reload the page and try again.' };
    case 'running':
      return { status: 409, error: 'Your last links are still being added. Wait until they are done, or stop them.' };
    case 'starts':
      return { status: 429, error: 'Too many tries. Try again in an hour.' };
    case 'goes':
      return { status: 429, error: `You can add several links ${GOES_PER_HOUR} times an hour. Try again later, or add one by itself.` };
    case 'links':
      return {
        status: 429,
        error: left
          ? `You can add ${LINKS_PER_DAY} links a day this way, and have ${left} left. Take some out, or add them tomorrow.`
          : `You can add ${LINKS_PER_DAY} links a day this way. Add the rest tomorrow, or one by itself.`,
      };
  }
}

router.post('/', (req: Request, res: Response) => {
  const parsed = startSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Paste one link per line.' });
    return;
  }
  const links = parsed.data.links.map(l => l.trim()).filter(l => l !== '');
  if (links.length === 0) {
    res.status(400).json({ error: 'Paste one link per line.' });
    return;
  }
  if (links.length > LINKS_PER_GO) {
    res.status(400).json({ error: `That's ${links.length} links. Paste at most ${LINKS_PER_GO} at a time.` });
    return;
  }
  const result = startGo(req.user!.userId, parsed.data.key, links);
  if ('refused' in result) {
    const { status, error } = refusal(result);
    res.status(status).json({ error, code: result.refused });
    return;
  }
  res.json(result.go);
});

/** The user's last go, running or ended within the hour; null when there is none. */
router.get('/', (req: Request, res: Response) => {
  res.json({ go: currentGo(req.user!.userId) });
});

router.get('/:key', (req: Request, res: Response) => {
  const go = currentGo(req.user!.userId);
  if (go?.key !== req.params.key) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json(go);
});

router.post('/:key/stop', (req: Request, res: Response) => {
  const go = stopGo(req.user!.userId, String(req.params.key));
  if (!go) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json(go);
});

export default router;
