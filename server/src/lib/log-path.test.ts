import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { loggablePath } from './log-path.js';

// Made-up tokens and codes only.
const at = (path: string) => loggablePath({ baseUrl: '', path });

describe('loggablePath', () => {
  it.each([
    ['/api/buy/Int3ntT0k3n', '/api/buy/[redacted]'],
    ['/api/buy/Int3ntT0k3n/resolve', '/api/buy/[redacted]/resolve'],
    ['/api/buy//Int3ntT0k3n/resolve', '/api/buy/[redacted]/resolve'],
    ['/API/Buy/Int3ntT0k3n/approve', '/API/Buy/[redacted]/approve'],
    ['/api/public/wishlist/W1shT0k3n/claim/7', '/api/public/wishlist/[redacted]/claim/7'],
    ['/api/auth/invite-info/Inv1teC0de', '/api/auth/invite-info/[redacted]'],
  ])('redacts the capability in %s', (path, logged) => {
    expect(at(path)).toBe(logged);
  });

  it.each(['/api/trackers/42', '/api/buy', '/api/public/products/made-up-slug', '/api/auth/login', '/sync'])(
    'leaves %s as it is', (path) => {
      expect(at(path)).toBe(path);
    },
  );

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
