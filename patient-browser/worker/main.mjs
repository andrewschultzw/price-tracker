/**
 * Entry point: node worker/main.mjs (Node 20). Settings from the environment
 * (systemd EnvironmentFile, mode 600):
 *
 *   PB_SERVER_URL   price-tracker, called directly on the LAN, e.g. http://app-host:3100
 *   PB_TOKEN        the box's bearer token (its sha256 is BROWSER_BOX_TOKEN_SHA256 on the server)
 *   PB_LOCAL_KEY    shared with the companion extension's config.json
 *   PB_PORT         local port for the extension (default 8790, 127.0.0.1 only)
 */
import { createWorker } from './worker.mjs';

function required(name) {
  const v = (process.env[name] ?? '').trim();
  if (!v) {
    console.error(JSON.stringify({ level: 'error', msg: `${name} is required` }));
    process.exit(1);
  }
  return v;
}

const serverUrl = required('PB_SERVER_URL').replace(/\/+$/, '');
if (!/^https?:\/\//.test(serverUrl)) {
  console.error(JSON.stringify({ level: 'error', msg: 'PB_SERVER_URL must be an http(s) URL' }));
  process.exit(1);
}
const localKey = required('PB_LOCAL_KEY');
if (localKey.length < 24) {
  console.error(JSON.stringify({ level: 'error', msg: 'PB_LOCAL_KEY must be at least 24 characters' }));
  process.exit(1);
}
const port = Number(process.env.PB_PORT || 8790);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(JSON.stringify({ level: 'error', msg: 'PB_PORT must be a port number' }));
  process.exit(1);
}

const worker = createWorker({ serverUrl, token: required('PB_TOKEN'), localKey, port });
await worker.listen();
console.log(JSON.stringify({ time: new Date().toISOString(), level: 'info', msg: 'patient browser worker started', port, serverUrl }));

const timer = setInterval(() => {
  worker.tick().catch(err => console.error(JSON.stringify({ level: 'error', msg: 'tick failed', err: String(err) })));
}, 15_000);
void worker.tick();

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    clearInterval(timer);
    await worker.shutdown(); // gives back the job being loaded, if any
    await worker.close();
    process.exit(0);
  });
}
