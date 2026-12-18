import { describe, it, expect } from 'vitest';
import http from 'node:http';
import express from 'express';
import request from 'supertest';

// vitest.setup.ts makes supertest serve each app on 127.0.0.1 only. Served on
// every address (supertest's own listen(0)), the port could be shared with
// another process listening on 127.0.0.1, which on macOS then takes the
// test's connection and answers it: a reply the route can't produce.

/** Try to listen on 127.0.0.1 at a port, as another process would. */
function foreignBind(port: number): Promise<string> {
  return new Promise(resolve => {
    const foreign = http.createServer((_q, s) => { s.statusCode = 401; s.end('not the app'); });
    foreign.once('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'error'));
    foreign.listen(port, '127.0.0.1', () => foreign.close(() => resolve('bound')));
  });
}

describe('supertest serves the app on 127.0.0.1 only', () => {
  it('the connection arrives on an IPv4 loopback listener, not a dual-stack one', async () => {
    const app = express();
    app.get('/where', (req, res) => { res.json({ local: req.socket.localAddress }); });
    const res = await request(app).get('/where');
    // A dual-stack (::) listener sees an IPv4 peer as ::ffff:127.0.0.1.
    expect(res.body.local).toBe('127.0.0.1');
  });

  it("no other listener can take the app's port on 127.0.0.1 while the request runs", async () => {
    const app = express();
    app.get('/steal', async (req, res) => { res.json({ foreign: await foreignBind(req.socket.localPort!) }); });
    const res = await request(app).get('/steal');
    expect(res.status).toBe(200);
    expect(res.body.foreign).toBe('EADDRINUSE');
  });

  it('keeps the query string, and closes the server after the reply', async () => {
    const app = express();
    app.get('/echo', (req, res) => { res.json({ q: req.query.q }); });
    const server = http.createServer(app);
    const res = await request(server).get('/echo').query({ q: 'made up' });
    expect(res.body.q).toBe('made up');
    expect(server.listening).toBe(false);
  });

  it('works for an agent making several requests', async () => {
    const app = express();
    let n = 0;
    app.get('/count', (_req, res) => { n += 1; res.json({ n }); });
    const agent = request.agent(app);
    expect((await agent.get('/count')).body.n).toBe(1);
    expect((await agent.get('/count')).body.n).toBe(2);
  });

  it('a request that fails before it is sent (a bad path) fails plainly instead of hanging', async () => {
    const app = express();
    await expect(request(app).get('no-leading-slash')).rejects.toThrow(/Invalid URL/);
  });

  it('a second end() is refused, never sent to the port-less placeholder', async () => {
    const app = express();
    app.get('/once', (_req, res) => { res.json({ ok: true }); });
    const test = request(app).get('/once');
    const first = new Promise(resolve => test.end((_err, res) => resolve(res)));
    expect(() => test.end(() => undefined)).toThrow('.end() was called twice');
    expect(((await first) as { body: { ok: boolean } }).body.ok).toBe(true);
  });

  it('follows redirects: superagent re-sends through end() itself, which is not a second call', async () => {
    const app = express();
    app.get('/old', (_req, res) => { res.redirect(301, '/middle?x=1'); });
    app.get('/middle', (req, res) => { res.redirect(302, `/new?x=${String(req.query.x)}`); });
    app.get('/new', (req, res) => { res.json({ at: 'new', x: req.query.x, local: req.socket.localAddress }); });
    const one = await request(app).get('/middle?x=2').redirects(1);
    expect(one.status).toBe(200);
    expect(one.body).toEqual({ at: 'new', x: '2', local: '127.0.0.1' });
    const two = await request(app).get('/old').redirects(2);
    expect(two.body).toEqual({ at: 'new', x: '1', local: '127.0.0.1' });
    expect(two.redirects).toHaveLength(2);
  });

  it('a second end() after the request went out is still refused (superagent\'s own check)', async () => {
    const app = express();
    app.get('/once', (_req, res) => { res.json({ ok: true }); });
    const test = request(app).get('/once');
    const res = await new Promise<{ body: { ok: boolean } }>(resolve => test.end((_err, r) => resolve(r as { body: { ok: boolean } })));
    expect(res.body.ok).toBe(true);
    expect(() => test.end(() => undefined)).toThrow('.end() was called twice');
  });

  it('a listen failure fails the request instead of hanging', async () => {
    const server = http.createServer((_q, s) => s.end());
    server.listen = function (this: http.Server) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('made-up listen failure'), { code: 'EACCES' })));
      return this;
    } as unknown as typeof server.listen;
    await expect(request(server).get('/')).rejects.toThrow('made-up listen failure');
  });
});
