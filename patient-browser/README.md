# Patient browser (the box side)

Some stores turn the price-tracker server away (Home Depot's Akamai, for one). The patient browser is a small, separate box running an **ordinary Chromium**: headful on a virtual display, with a persistent profile. It loads those stores' pages slowly, one at a time, and hands the HTML back. When a store shows a human check, you get an ntfy ping, solve it once in the box's remote view, and the checks carry on.

The server side (scheduling, pacing, verdicts, pings) is `server/src/scheduler/browser-box.ts`, behind `BROWSER_BOX_ENABLED`. This folder is what runs on the box:

| Path | What |
|---|---|
| `worker/` | Node 20, no dependencies. Claims one job at a time from price-tracker, holds it while the browser loads it, posts the page back gzipped, heartbeats, and gives a job back if the page never comes. Listens on `127.0.0.1` for the extension. |
| `extension/` | A small MV3 extension, no build step. Every 30 s it asks the worker for a URL, opens it in a normal tab, waits 8–20 s after load, reads the rendered page, and posts it to the worker. A tab on a human check stays open, and is re-read after each navigation and every 5 minutes until the check clears. |
| `deploy/` | Reference systemd units and Chromium policies for the box's Ansible role. |

## What it deliberately doesn't do

- No automation driver: no Playwright, no CDP or remote-debugging port, no `--enable-automation`. The browser is what a person runs, so there is nothing to hide.
- No stealth or fingerprint plugins, no captcha-solving services, no proxies, no fast polling. Pacing is decided by the server.
- No logins. Sync, the password manager and autofill are off by policy (`deploy/chromium-policies.json` → `/etc/chromium/policies/managed/`).
- The extension opens only URLs the worker hands it, and touches no other tabs.

## Configuration

**Worker** (`/opt/patient-browser/.env`, mode 600):

```
PB_SERVER_URL=http://<app-host>:3100   # directly on the LAN, never through the reverse proxy
PB_TOKEN=<random 32+ bytes>             # the server holds only its sha256 (BROWSER_BOX_TOKEN_SHA256)
PB_LOCAL_KEY=<random 24+ chars>         # shared with the extension
PB_PORT=8790
```

**Extension:** copy `extension/config.example.json` to `extension/config.json` (not in git) with the same `PB_LOCAL_KEY`.
- The worker's local API requires that key in an `X-PB-Key` header and never answers a CORS preflight.
- So a web page open in the same browser can't call it.

Generate the secrets:

```
openssl rand -hex 32                    # PB_TOKEN
printf '%s' "<PB_TOKEN>" | sha256sum    # BROWSER_BOX_TOKEN_SHA256 on the server
openssl rand -hex 24                    # PB_LOCAL_KEY
```

## Box layout (for Archy to confirm)

Debian 13 with its packaged Node 20.

**Units:**
- `pb-xvfb` (`:1`);
- a minimal window manager;
- `x11vnc` on localhost behind `novnc`/`websockify`, LAN/tailnet only;
- `pb-worker`;
- `pb-chromium`.

**Paths:**
- `/opt/patient-browser/{worker,extension,.env}`;
- the profile at `/var/lib/patient-browser/profile`.

Everything runs as the unprivileged user `pb`.

**After the first start**, in the remote view:
- check that `chrome://sandbox` shows the sandbox on;
- check that `navigator.webdriver` is `false` in a page's console;
- set your Home Depot store once (prices are recorded as the online price for now).

## Tests

```
npm test        # node --test; runs on Node 20 and 22
```

The repo's CI runs these on Node 20, the box's version.
