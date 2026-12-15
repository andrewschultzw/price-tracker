# Patient browser (the box side)

Some stores turn the price-tracker server away (Home Depot's Akamai, for one). The patient browser is a small, separate box running an **ordinary Chromium**: headful on a virtual display, with a persistent profile. It loads those stores' pages slowly, one at a time, and hands the HTML back. When a store shows a human check, you get an ntfy ping, solve it once in the box's remote view, and the checks carry on.

The server side (scheduling, pacing, verdicts, pings) is `server/src/scheduler/browser-box.ts`, behind `BROWSER_BOX_ENABLED`. This folder is what runs on the box:

| Path | What |
|---|---|
| `worker/` | Node 20, no dependencies. Claims one job at a time from price-tracker, holds it while the browser loads it, posts the page back gzipped, heartbeats, and gives a job back if the page never comes, its tab is lost, or the worker stops. Claims only while the extension is polling, so a closed browser doesn't spend the day's budget. Keeps no state of its own: tabs parked on a human check survive a worker restart. Listens on `127.0.0.1` for the extension. |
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
- `/opt/patient-browser/worker` and `/opt/patient-browser/extension` (unpacked): owned by root, read-only to `pb`. Neither needs write access at runtime. Chromium keeps the extension's state in the profile, not in the extension folder.
- `/opt/patient-browser/extension/config.json` holds the local key: `root:pb`, mode `0640`. Chromium, running as `pb`, has to read it.
- `/opt/patient-browser/.env`: `root:root`, mode `0600`. systemd reads it before dropping to `pb`.
- the profile at `/var/lib/patient-browser/profile`: owned by `pb`. This is the only place the browser writes.

Everything runs as the unprivileged user `pb`.

**The extension's ID is fixed:** `fhbjojgcgmhglfjdkoebodmkjiolfbbk`. It comes from the public key in `manifest.json` (`"key"`). If the box's policy blocks extensions (`ExtensionInstallBlocklist: ["*"]`), add that ID to `ExtensionInstallAllowlist`.

How it gets loaded:
- **Now:** unpacked, using `--load-extension` (see `deploy/pb-chromium.service`). Chrome 137 and later ignore that flag unless `--disable-features=DisableLoadExtensionCommandLineSwitch` is also passed. The unit passes it.
- **If Debian's Chromium refuses that:** force-install a packed copy by policy. Use `ExtensionInstallForcelist: ["fhbjojgcgmhglfjdkoebodmkjiolfbbk;<update URL>"]`, where the update URL points to an `updates.xml` served on the box. The copy must be a `.crx` signed with a private key that matches `"key"`. No such private key exists yet. For this route, make a fresh key pair on the box and keep the private key there, never in a repo. Then put its public key in `manifest.json`, which changes the ID; the allowlist and forcelist must change to match.

**To pick up a new extension version, restart `pb-chromium`.** Don't use Reload in `chrome://extensions`. A reload gives the extension a new session: it gives back the jobs of its open tabs, which is correct, but then stops tracking those tabs, so they stay open until someone closes them.

**After the first start**, in the remote view:
- check that `chrome://sandbox` shows the sandbox on;
- check that `navigator.webdriver` is `false` in a page's console;
- set your Home Depot store once (prices are recorded as the online price for now).

## Tests

```
npm test        # node --test; runs on Node 20 and 22
```

The repo's CI runs these on Node 20, the box's version.
