// supertest serves an app with listen(0), which binds every address (::),
// then connects to 127.0.0.1. On macOS another process may already listen
// on 127.0.0.1 at that same port (a desktop app on a random local port, a
// test stub in a parallel run): the wildcard bind is allowed, and the more
// specific 127.0.0.1 listener gets the connection, so a test now and then
// got a stranger's reply (a 401 or 404 its route can't produce). Binding
// 127.0.0.1 itself makes the kernel refuse such a port, so the reply is
// always the app's. A host-specific listen reports its port only once
// listening, so the request waits for that. (Not supported: .pipe(), which
// needs the request at once; no test uses it.)
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import { Server as TlsServer } from 'node:tls';

type SupertestTest = {
  url: string;
  _server?: Server;
  _loopback?: { ready: Promise<void>; app: Server; path: string; ended: boolean; sent: boolean };
};
type EndCallback = ((err: unknown, res?: unknown) => void) | undefined;

const PATCHED = Symbol.for('price-tracker.supertest-loopback');
const Test = createRequire(import.meta.url)('supertest/lib/test.js');
const proto = Test.prototype as {
  [PATCHED]?: true;
  serverAddress(this: SupertestTest, app: Server, path: string): string;
  end(this: SupertestTest, fn: EndCallback): unknown;
};

if (!proto[PATCHED]) {
  proto[PATCHED] = true;
  const originalServerAddress = proto.serverAddress;
  const originalEnd = proto.end;

  proto.serverAddress = function (app, path) {
    if (app.address()) return originalServerAddress.call(this, app, path);
    const ready = new Promise<void>((resolve, reject) => {
      app.once('error', reject);
      app.listen(0, '127.0.0.1', () => {
        app.off('error', reject);
        resolve();
      });
    });
    this._server = app; // closed after the reply, as supertest does
    this._loopback = { ready, app, path, ended: false, sent: false };
    return `http://127.0.0.1${path}`; // the port is filled in once listening
  };

  proto.end = function (fn) {
    const loopback = this._loopback;
    // Once the request has gone out, superagent decides: following a
    // redirect, it resets its own end() check and calls end() again on the
    // new URL (allowed); a caller's second end() it refuses itself.
    if (!loopback || loopback.sent) return originalEnd.call(this, fn);
    // A second call before then: refused, as superagent would, and it must
    // never go out to the port-less placeholder URL (port 80).
    if (loopback.ended) throw new Error('.end() was called twice. This is not supported in superagent');
    loopback.ended = true;
    loopback.ready.then(
      () => {
        const { port } = loopback.app.address() as { port: number };
        const protocol = loopback.app instanceof TlsServer ? 'https' : 'http';
        this.url = `${protocol}://127.0.0.1:${port}${loopback.path}`;
        loopback.sent = true;
        try {
          originalEnd.call(this, fn);
        } catch (err) {
          // Thrown before a request went out (a bad URL, say): fail the
          // request, as it would have without this file, and free the port.
          loopback.app.close();
          fn?.(err);
        }
      },
      err => fn?.(err),
    );
    return this;
  };
}
