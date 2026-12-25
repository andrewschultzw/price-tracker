import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { loggablePath } from './log-path.js';
import { appErrorHandler } from './http-errors.js';
import { logger } from '../logger.js';

// Made-up tokens and codes only.
const at = (path: string) => loggablePath({ baseUrl: '', path });

describe('loggablePath', () => {
  it.each([
    ['/api/buy/Int3ntT0k3n', '/api/buy/[redacted]'],
    ['/api/buy/Int3ntT0k3n/resolve', '/api/buy/[redacted]/resolve'],
    ['/api/buy//Int3ntT0k3n/resolve', '/api/buy/[redacted]/resolve'],
    ['/api//buy/Int3ntT0k3n', '/api/buy/[redacted]'],
    ['/api/auth//invite-info/Inv1teC0de', '/api/auth/invite-info/[redacted]'],
    ['/API/AUTH//INVITE-INFO/Inv1teC0de', '/API/AUTH/INVITE-INFO/[redacted]'],
    ['/api/public//wishlist/W1shT0k3n', '/api/public/wishlist/[redacted]'],
    ['/API/Buy/Int3ntT0k3n/approve', '/API/Buy/[redacted]/approve'],
    ['/api/public/wishlist/W1shT0k3n/claim/7', '/api/public/wishlist/[redacted]/claim/[redacted]'],
    ['/API/Public/Wishlist/W1shT0k3n//Claim//7/', '/API/Public/Wishlist/[redacted]/Claim/[redacted]/'],
    ['/api/auth/invite-info/Inv1teC0de', '/api/auth/invite-info/[redacted]'],
    // The client's page paths, which the server answers with index.html.
    ['/buy/Int3ntT0k3n', '/buy/[redacted]'],
    ['//wishlist/W1shT0k3n', '/wishlist/[redacted]'],
    ['/Wishlist/W1shT0k3n/', '/Wishlist/[redacted]/'],
  ])('redacts the capability in %s', (path, logged) => {
    expect(at(path)).toBe(logged);
  });

  it.each(['/api/trackers/42', '/api/buy', '/api/public/products/made-up-slug', '/api/auth/login', '/sync', '/buy', '/wishlistings/x', '/p/made-up-slug'])(
    'leaves %s as it is', (path) => {
      expect(at(path)).toBe(path);
    },
  );

  it('a fault on /api/auth//invite-info/<code> (Express routes it) is logged with the code redacted', async () => {
    const auth = express.Router();
    auth.get('/invite-info/:code', () => { throw new Error('made-up fault'); });
    const app = express();
    app.use('/api/auth', auth);
    app.use(appErrorHandler);
    const error = vi.spyOn(logger, 'error').mockImplementation((() => {}) as never);
    try {
      expect((await request(app).get('/api/auth//invite-info/Inv1teC0de')).status).toBe(500);
      expect((await request(app).get('/API/AUTH//INVITE-INFO/Inv1teC0de')).status).toBe(500);
      const paths = error.mock.calls.map(c => (c[0] as { path: string }).path);
      expect(paths).toEqual(['/api/auth/invite-info/[redacted]', '/API/AUTH/INVITE-INFO/[redacted]']);
      expect(JSON.stringify(error.mock.calls)).not.toContain('Inv1teC0de');
    } finally {
      error.mockRestore();
    }
  });

  it('joins the mount point, so a middleware inside a router sees the whole path', async () => {
    const seen: string[] = [];
    const app = express();
    app.use('/api/buy', (req, res) => { seen.push(loggablePath(req)); res.end(); });
    app.use('/api/trackers', (req, res) => { seen.push(loggablePath(req)); res.end(); });
    await request(app).post('/api/buy/Int3ntT0k3n/resolve?x=1');
    await request(app).get('/api/trackers/42');
    expect(seen).toEqual(['/api/buy/[redacted]/resolve', '/api/trackers/42']);
  });
});
