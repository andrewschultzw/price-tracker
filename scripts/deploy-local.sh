#!/bin/bash
# Build-on-302 deploy. Usage: deploy-local.sh <git-sha> [--no-restart]
# Invoked by the deploy-listener after CI passes on main. Checks out the exact
# validated SHA, builds server + client locally, backs up the DB, restarts the
# service, and verifies the live bundle matches what was built.
set -euo pipefail

SHA="${1:?usage: deploy-local.sh <git-sha> [--no-restart]}"
MODE="${2:-}"

DEPLOY_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="$DEPLOY_DIR/data"
BACKUP_DIR="/opt/price-tracker-backups"
PUBLIC_URL="${DEPLOY_PUBLIC_URL:-https://prices.schultzsolutions.tech}"

cd "$DEPLOY_DIR"

# The commit that is live now: the release manifest covers PREV_SHA..SHA.
# The server writes data/last-deployed-sha once it has come up and recorded
# its release (server/src/release/releases.ts), so a build that crashed at
# start never counts as deployed. Not HEAD: a deploy that failed after its
# checkout leaves HEAD on a commit that never went live. HEAD is only the
# fallback before the server has written the file.
LAST_DEPLOYED_FILE="$DATA_DIR/last-deployed-sha"
if [ -s "$LAST_DEPLOYED_FILE" ]; then
  PREV_SHA=$(head -c 64 "$LAST_DEPLOYED_FILE" | tr -dc '0-9a-f')
else
  PREV_SHA=$(git rev-parse --verify --quiet HEAD || true)
fi

echo "=== Fetching origin ==="
git fetch --quiet origin

echo "=== Checking out $SHA ==="
# Detached HEAD is intentional on the deploy box — each deploy checks out an exact SHA.
git checkout --quiet --detach "$SHA"

echo "=== Building server ==="
( cd server && npm ci --no-audit --no-fund && npm run build )

# Version, notes (changes/*.md) and Feedback-Id trailers for PREV_SHA..SHA,
# read by the server at start. A failure here stops the deploy before the
# restart, so the live version keeps running.
echo "=== Writing release manifest (since ${PREV_SHA:-none}) ==="
node server/dist/release/write-manifest.js "$PREV_SHA" "$SHA" server/dist/release.json

echo "=== Building client (with client/.env VITE_* vars) ==="
( cd client && npm ci --no-audit --no-fund && npm run build )

# Safety net for the 'silent stale bundle' class of bug: capture the freshly
# built bundle name so we can confirm the live site actually serves it.
LOCAL_BUNDLE=$(ls "$DEPLOY_DIR/client/dist/assets/" 2>/dev/null | grep -E '^index-[A-Za-z0-9_-]+\.js$' | head -1 || true)
if [ -z "$LOCAL_BUNDLE" ]; then
  echo "ERROR: no client bundle in client/dist/assets/ — vite build silently failed?" >&2
  exit 1
fi
echo "=== Built bundle: $LOCAL_BUNDLE ==="

if [ "$MODE" = "--no-restart" ]; then
  echo "=== --no-restart: skipping DB backup, restart, and live verify ==="
  echo "=== Dry run complete ==="
  exit 0
fi

# Back up the DB before restart (rotate, keep last 10).
if [ -f "$DATA_DIR/price-tracker.db" ]; then
  mkdir -p "$BACKUP_DIR"
  TIMESTAMP=$(date +%Y%m%d-%H%M%S)
  cp "$DATA_DIR/price-tracker.db" "$BACKUP_DIR/price-tracker-$TIMESTAMP.db"
  echo "=== Database backed up: price-tracker-$TIMESTAMP.db ==="
  ls -t "$BACKUP_DIR"/price-tracker-*.db 2>/dev/null | tail -n +11 | xargs -r rm
fi

echo "=== Restarting service ==="
systemctl restart price-tracker

echo "=== Verifying live bundle ==="
sleep 2  # let nginx/express settle after restart
LIVE_BUNDLE=$(curl -s --max-time 15 "$PUBLIC_URL/" | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1 | sed 's|assets/||' || true)
if [ -z "$LIVE_BUNDLE" ]; then
  echo "ERROR: could not extract bundle from $PUBLIC_URL/ — production HTML unparseable" >&2
  exit 1
fi
if [ "$LIVE_BUNDLE" != "$LOCAL_BUNDLE" ]; then
  echo "ERROR: bundle mismatch — local=$LOCAL_BUNDLE live=$LIVE_BUNDLE" >&2
  echo "Live site is NOT serving the new build. Check rebuild logs and CDN cache." >&2
  exit 1
fi
echo "=== Bundle verified live: $LIVE_BUNDLE ==="

# The server records its release at start. If that failed it still runs,
# reporting version "unknown" (see the journal); fail here so the
# deploy-failure alert says so.
# (Captured, not piped into grep -q: with pipefail an early grep exit
# could fail the pipeline on curl's SIGPIPE.)
HEALTH=$(curl -s --max-time 15 "$PUBLIC_URL/api/health" || true)
case "$HEALTH" in
  *'"version":"v'*) ;;
  *)
    echo "ERROR: live server is up but could not record its release (bad release.json?); see journalctl -u price-tracker" >&2
    exit 1
    ;;
esac
echo "=== Release version live ==="
echo "=== Deploy complete: $SHA ==="
