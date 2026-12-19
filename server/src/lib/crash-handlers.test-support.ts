// Run by crash-handlers.test.ts in a child process, so a crash is a real one:
// the real logger, the real process handlers, and a real exit.
//   in-request: a route NOT wrapped in asyncRoute rejects after an await.
//   no-request: a timer throws, outside any request.
import type { AddressInfo } from 'node:net';
import express from 'express';
import { installCrashHandlers, rememberRequest } from './crash-handlers.js';

// The default, as index.ts installs them: the synchronous crash logger.
installCrashHandlers();

if (process.argv[2] === 'no-request') {
  setTimeout(() => { throw new Error('made-up fault in a timer'); }, 1);
} else {
  const app = express();
  app.use(rememberRequest);
  app.post('/api/buy/:token/resolve', async () => {
    await new Promise(resolve => setTimeout(resolve, 1));
    throw new Error('made-up fault after an await');
  });
  const server = app.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    // Never answered: the process exits first.
    fetch(`http://127.0.0.1:${port}/api/buy/Int3ntT0k3n/resolve`, { method: 'POST' }).catch(() => undefined);
  });
}
