# Deployment Guide — Price Tracker

## Infrastructure

| Component | Location |
|-----------|----------|
| Dev machine | CT 300 (192.168.1.164) |
| Production server | CT 302 (192.168.1.166) |
| Domain | prices.schultzsolutions.tech |
| Reverse proxy | NPM on CT 100 |
| Code repo | /root/price-tracker (CT 300) |
| Production install | /opt/price-tracker (CT 302) |

## Production Layout (CT 302)

```
/opt/price-tracker/
  .env                        # All env vars (single source of truth)
  scripts/
    deploy.sh                 # Run from CT 300 to deploy
    rebuild.sh                # Run on CT 302 by deploy.sh
  server/
    dist/                     # Compiled server JS
    node_modules/
    package.json
  client/
    dist/                     # Built frontend SPA
    node_modules/
    package.json
  data/
    price-tracker.db          # SQLite database (persists through deploys)

/opt/price-tracker-backups/   # Auto DB backups (last 10 kept)
```

## Environment Variables

All env vars live in `/opt/price-tracker/.env`. The systemd service loads them via `EnvironmentFile=`.

| Variable | Required | Description |
|----------|----------|-------------|
| `PORT` | Yes | Server port (3100) |
| `DATABASE_PATH` | Yes | **Absolute path** to SQLite DB (`/opt/price-tracker/data/price-tracker.db`) |
| `NODE_ENV` | Yes | `production` in prod |
| `JWT_SECRET` | Yes (prod) | 64-char hex string for signing JWTs. Generate with `openssl rand -hex 32` |
| `COOKIE_SECURE` | No | Secure attribute on auth cookies. Defaults to on in production. **Set to `false` when serving plain HTTP** (e.g. LAN-only homelab without TLS) — browsers reject Secure cookies over http:// and login breaks. Keep the default behind HTTPS. |
| `DISCORD_WEBHOOK_URL` | No | Deprecated — users now configure webhooks per-account in the app |

**Important:** `DATABASE_PATH` must be an absolute path. The systemd service runs with `WorkingDirectory=/opt/price-tracker/server`, so relative paths resolve from there, not the project root.

## Systemd Service

**Location:** `/etc/systemd/system/price-tracker.service`

```ini
[Unit]
Description=Price Tracker
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/price-tracker/server
EnvironmentFile=/opt/price-tracker/.env
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

**Key points:**
- `EnvironmentFile` is the single source of truth for env vars — do NOT add `Environment=` lines
- `WorkingDirectory` is `/opt/price-tracker/server` (where `dist/index.js` lives)
- Service auto-restarts on failure with 5s delay

**Commands:**
```bash
systemctl status price-tracker       # Check status
systemctl restart price-tracker      # Restart
systemctl stop price-tracker         # Stop
journalctl -u price-tracker -f       # Tail logs
journalctl -u price-tracker -n 50    # Last 50 log lines
```

## Deploy Process

From CT 300:

```bash
cd /root/price-tracker
bash scripts/deploy.sh --live
```

Without `--live` (or with anything else) it only says what it would do and to
which server, and stops.

**What it does:**
1. Builds server (`tsc`) and client (`vite build`) locally on CT 300
2. Rsyncs everything to CT 302 (excludes: `node_modules`, `.git`, `data`, `.env`, `.worktrees`)
3. SSHes to CT 302 and runs `scripts/rebuild.sh`

**What rebuild.sh does on CT 302:**
1. Backs up the DB to `/opt/price-tracker-backups/` (keeps last 10)
2. `npm ci` + `npm run build` for server
3. `npm ci` + tests for client — the client is **not** rebuilt here; the deploy
   scripts run `vite build` on the building machine so `VITE_*` vars from that
   machine's `client/.env` bake into the bundle
4. `systemctl restart price-tracker`

## Database

- **Engine:** SQLite via better-sqlite3
- **Location:** `/opt/price-tracker/data/price-tracker.db`
- **Pragmas:** WAL mode, foreign keys ON
- **Backups:** Auto-backup before each deploy to `/opt/price-tracker-backups/`
- **Migrations:** Run automatically on server start via `db/migrations.ts` (version tracked in `schema_migrations` table)
- **Going back to a build from before migration v53:** that build doesn't know private items (those added with an app key). While it runs, they count like any other item: on the public page of a product someone else tracks or tracked, in the community low, Deals, "also tracked by" and the savings total. An admin's are also read like the admin's own items: from local addresses and by the patient browser. The marks stay in the database, and two triggers keep it from making public pages for them. The next start of a newer build hides them and their prices again. Three things stay as they were left. A public page that had no title yet may have got the store's product title from a private item's check, and with it a new address and a place in the sitemap. The page of a short link may stay, empty, instead of leading to the product's page. And an account recovery done meanwhile revoked API keys but not app keys: ask that user to remove theirs in Settings, under "App keys".
- **Going back to a build from before migration v54:** that build has no routes for another app: it can't add, look up or undo until a newer build runs again. What was added stays, private as before, and is checked. While the older build runs, a target sent in another currency than the shop's isn't taken off and can send an alert, and an item waiting for its first target gets none; a newer build sets it at the next good read. A link that leads to another shop is read there, like any other. An item added shortly before doesn't count as the user having been here, so a reminder or a pause can come earlier. And two things the owner does there aren't noticed later: a target set and cleared again (a newer build may still set the first one), and a changed link (no first target comes from the new one). An Undo still leaves such an item alone once anything on it differs, and also when that build named it after its page.
- **An Undo by another app** deletes the item with its prices, its picture and any email still waiting. An alert already handed to its sender may still arrive.
- **`SETTINGS_ENCRYPTION_KEY` rotation:** the key encrypts the stored notification settings, and (from migration v35) a sub-key of it hashes old public-page slugs in `public_product_slug_redirects`. Rotating it without re-encrypting breaks both: stored webhook/ntfy settings stop decrypting, and every old `/p/<slug>` link that used to 301 now 404s.

## Auth System

- JWT access tokens (15 min) + refresh tokens (30 days) in httpOnly cookies
- Invite-only registration — admin generates invite codes from the Admin panel
- First-run: server logs a one-time setup URL to stdout for creating the admin account

## Adding a New Env Var

1. Add to `/opt/price-tracker/.env` on CT 302
2. Restart: `systemctl restart price-tracker`
3. No need to edit the systemd service file

## First-Time Setup (new server)

1. Clone repo and run `bash scripts/deploy.sh --live`
2. SSH to CT 302, create `.env` with required vars (generate `JWT_SECRET` with `openssl rand -hex 32`)
3. Restart service, check logs for the setup URL: `journalctl -u price-tracker -n 20`
4. Visit the setup URL to create the admin account
5. Configure reverse proxy (NPM on CT 100) to point `prices.schultzsolutions.tech` to `192.168.1.166:3100`

## Push-to-deploy (webhook)

Merging to `main` triggers CI. When CI passes, GitHub sends a `workflow_run`
webhook to the `deploy-listener` on CT 302, which rebuilds and restarts the app.

**Flow:** push → CI (GitHub-hosted) → `workflow_run` webhook → CF tunnel → NPM
(`pt-deploy.schultzsolutions.tech`) → `192.168.1.166:9000` listener → verify HMAC +
CI/success/main → `scripts/deploy-local.sh <sha>` (checkout SHA, build server +
client, back up DB, restart, verify live bundle).

**Break-glass (manual):** if the webhook chain is down, deploy from CT 300 with
`bash scripts/deploy.sh --live`.

**Listener logs:** `journalctl -u price-tracker-deploy -f` on CT 302.

**Environment:** the listener reads `/opt/price-tracker-deploy/.env`
(`DEPLOY_WEBHOOK_SECRET`, `DEPLOY_PORT`, `DEPLOY_BIND_HOST`, `DEPLOY_REPO_ROOT`,
`DEPLOY_PUBLIC_URL`). `deploy-local.sh` also honors `DEPLOY_PUBLIC_URL` (defaults
to the prod URL).

**Deploy-failure alerts (optional):** set `DEPLOY_ALERT_NTFY_URL` (an ntfy topic
URL, e.g. `https://ntfy.schultzsolutions.tech/pt-deploy`) and, for an
auth-required instance, `DEPLOY_ALERT_NTFY_TOKEN` (sent as a Bearer header). On a
failed or timed-out deploy the listener posts a best-effort ntfy alert; unset =
journald-only. After editing the env, `systemctl restart price-tracker-deploy`.

### CT 302 deploy-listener setup (one-time)

Run in order. These are operational steps against CT 302 (`root@192.168.1.166`).

1. **Convert `/opt/price-tracker` to a clean clone tracking `origin/main`**
   (it is currently a local-only repo with no remote). Preserve `data/` and the
   `.env` files (all gitignored):
   ```bash
   systemctl stop price-tracker
   cd /opt
   cp -a price-tracker/data /opt/pt-data.bak
   cp price-tracker/.env /opt/pt-server.env.bak
   mv price-tracker price-tracker.old.$(date +%s)
   git clone https://github.com/andrewschultzw/price-tracker.git price-tracker
   cd price-tracker && rm -rf data && mv /opt/pt-data.bak data && cp /opt/pt-server.env.bak .env
   ```

2. **Create `client/.env`** with the public VAPID key (safe to store — it ships
   to browsers): `VITE_VAPID_PUBLIC_KEY=<value>` in `/opt/price-tracker/client/.env`.

3. **Create the listener secret env** (mode 600):
   ```bash
   mkdir -p /opt/price-tracker-deploy
   SECRET=$(openssl rand -hex 32)
   cat > /opt/price-tracker-deploy/.env <<ENV
   DEPLOY_WEBHOOK_SECRET=$SECRET
   DEPLOY_PORT=9000
   DEPLOY_BIND_HOST=0.0.0.0
   DEPLOY_REPO_ROOT=/opt/price-tracker
   DEPLOY_PUBLIC_URL=https://prices.schultzsolutions.tech
   ENV
   chmod 600 /opt/price-tracker-deploy/.env
   echo "$SECRET"   # copy into the GitHub webhook config
   ```

   > **Do not** add `NODE_ENV` to this file. The listener shares the app's logger/config module, whose production guard calls `process.exit(1)` if `NODE_ENV=production` and `JWT_SECRET` is unset — which would prevent the listener from starting.

4. **Build + install/enable services:**
   ```bash
   cd /opt/price-tracker
   ( cd server && npm ci --no-audit --no-fund && npm run build )
   ( cd client && npm ci --no-audit --no-fund && npm run build )
   cp scripts/price-tracker-deploy.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now price-tracker price-tracker-deploy
   ```

5. **Add the NPM proxy host** `pt-deploy.schultzsolutions.tech` →
   `192.168.1.166:9000` (HTTP, wildcard SSL). NPM runs on a separate host and
   reaches the listener over the LAN, so the listener binds `0.0.0.0`
   (`DEPLOY_BIND_HOST` above) rather than localhost. The HMAC signature — not the
   bind interface — is the security boundary; this matches how the app itself is
   exposed on `:3100`.

6. **Register the GitHub webhook** (use the secret from step 3):
   ```bash
   gh api -X POST repos/andrewschultzw/price-tracker/hooks \
     -f name=web -F active=true -f 'events[]=workflow_run' \
     -f config.url=https://pt-deploy.schultzsolutions.tech/hook \
     -f config.content_type=json -f config.secret='<SECRET>'
   ```
