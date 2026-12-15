# Patient browser (the box side)

Some stores turn the price-tracker server away (Home Depot's Akamai, for one). The patient browser is a small, separate box running an **ordinary Chromium**: headful on a virtual display, with a persistent profile. It loads those stores' pages slowly, one at a time, and hands the HTML back. When a store shows a human check, you get an ntfy ping, solve it once in the box's remote view, and the checks carry on.

The server side (scheduling, pacing, verdicts, pings) is `server/src/scheduler/browser-box.ts`, behind `BROWSER_BOX_ENABLED`. This folder is what runs on the box:

| Path | What |
|---|---|
| `worker/` | Node 20, no dependencies. Claims one job at a time from price-tracker, holds it while the browser loads it, posts the page back gzipped, heartbeats, and gives a job back if the page never comes, its tab is lost, or the worker stops. Claims only while the extension is polling, so a closed browser doesn't spend the day's budget. Keeps no state of its own: tabs parked on a human check survive a worker restart. Listens on `127.0.0.1` for the extension. |
| `extension/` | A small MV3 extension, no build step. Every 30 s it asks the worker for a URL, opens it in a normal tab, waits 8–20 s after load, reads the rendered page, and posts it to the worker. A tab on a human check stays open, and is re-read after each navigation and every 5 minutes until the check clears. |
| `deploy/` | Reference systemd units and Chromium policies. The box itself is built by the homelabmisc role, which keeps its own, more hardened versions. |

## What it deliberately doesn't do

- No automation driver: no Playwright, no CDP or remote-debugging port, no `--enable-automation`. The browser is what a person runs, so there is nothing to hide.
- No stealth or fingerprint plugins, no captcha-solving services, no proxies, no fast polling. Pacing is decided by the server.
- No logins. Sync, the password manager and autofill are off by policy (`deploy/chromium-policies.json` → `/etc/chromium/policies/managed/`).
- The extension opens only URLs the worker hands it, and touches no other tabs.

## Configuration

**Worker** (an environment file only root can read, e.g. `/etc/patient-browser/worker.env`):

```
PB_SERVER_URL=http://<app-host>:3100   # directly on the LAN, never through the reverse proxy
PB_TOKEN=<random 32+ bytes>             # the server holds only its sha256 (BROWSER_BOX_TOKEN_SHA256)
PB_LOCAL_KEY=<random 24+ chars>         # shared with the extension
PB_PORT=8790
```

**Extension:** `extension/config.json` (not in git; see `config.example.json`) holds the worker address and the same `PB_LOCAL_KEY`. The extension reads it from its own package, so it must be in the extension folder before loading or packing.
- The worker's local API requires that key in an `X-PB-Key` header and never answers a CORS preflight.
- So a web page open in the same browser can't call it.

Generate the secrets:

```
openssl rand -hex 32                    # PB_TOKEN
printf '%s' "<PB_TOKEN>" | sha256sum    # BROWSER_BOX_TOKEN_SHA256 on the server
openssl rand -hex 24                    # PB_LOCAL_KEY
```

## The box (VM 405)

Debian 13 with its packaged Node 20 and Chromium, built by the homelabmisc role; the role is the source of truth for the details below.

- **Users:**
  - the browser runs as `pb`;
  - the worker runs as its own user, `pbworker`, so only the worker holds `PB_TOKEN`, and only `pbworker` may reach price-tracker on the LAN.
- **Worker:**
  - code in `/opt/patient-browser/worker`, root-owned and read-only;
  - environment in `/etc/patient-browser/worker.env`, `root:root` `0600`, read by systemd before it drops privileges.
- **Extension:** installed by policy, not loaded unpacked; the box's policy blocks unpacked extensions.
  - The role packs `extension/` at the pinned commit into a `.crx`, with `config.json` rendered inside it. The signing key is the role's own, held in its secrets, and it strips any `key` from the manifest.
  - At pack time it sets the version to this manifest's 3-part version plus a fourth part that only grows. Chromium updates a policy-installed extension only when the offered version is higher. Keep `"version"` in `manifest.json` at three parts.
  - The `.crx` and `updates.xml` are served on `127.0.0.1` only, and `ExtensionInstallForcelist` installs from there.
  - The extension's ID comes from the role's signing key; the role sets it in the policy.
  - Nothing in this code depends on the ID.
- **Profile:** `/var/lib/patient-browser/profile`, owned by `pb`, and persistent. The extension keeps its tab records in `chrome.storage.local` there, to give jobs back after a browser restart. This is the only place the browser writes.

**Updating the extension:** restarting Chromium doesn't update a force-installed extension, as tested on the box. Chromium's own update check runs about every 5 hours, mid-session. So the role reinstalls instead, with Chromium stopped:
1. start Chromium once without the forcelist entry, which uninstalls the extension;
2. stop it;
3. restore the forcelist entry and start again, for a fresh install.

The uninstall clears the extension's storage, including the records that would give back the jobs of tabs open at the stop. So check after stopping Chromium, when nothing new can open:
- The worker's `GET /status` (with `X-PB-Key`) must show `"waiting": []`. Otherwise a job parked on a human check would stay held until the server's wait limit, so start Chromium again without reinstalling and try later.
- A job still `current` is fine: the worker gives it back after its 3-minute load timeout.
- `waiting` only empties when the browser posts or gives back those jobs, or when the worker restarts.
- Reading `/status` doesn't count as the extension being alive, so it never makes the worker claim.

If an update does land in a running browser (or after a Reload of an unpacked copy in `chrome://extensions`), the extension keeps each tab that still shows exactly the page it last saw there and gives back the jobs of the rest. Those other tabs stay open, untracked. Not covered: a poll that runs before Chromium reports the update gives back every job.

For an unpacked load elsewhere, e.g. testing on a laptop: `--load-extension=<folder>`. Chrome 137 and later also need `--disable-features=DisableLoadExtensionCommandLineSwitch`.

**After the first start**, in the remote view:
- check that `chrome://sandbox` shows the sandbox on;
- check that `navigator.webdriver` is `false` in a page's console;
- set your Home Depot store once (prices are recorded as the online price for now).

## Tests

```
npm test        # node --test; runs on Node 20 and 22
```

The repo's CI runs these on Node 20, the box's version.
